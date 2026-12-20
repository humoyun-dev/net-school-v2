package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/receipts"
	"github.com/lib/pq"
)

func respondError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	body := fmt.Appendf(nil, `{"error":{"code":%q,"message":%q,"correlationId":%q}}`, code, message, w.Header().Get(correlationHeader))
	sendJSON(w, r, status, body)
}

func authenticate(w http.ResponseWriter, r *http.Request, db *sql.DB, body []byte) (deviceauth.Device, bool) {
	device, err := deviceauth.Verify(r.Context(), db, r, body, time.Now())
	if err == nil {
		return device, true
	}
	if errors.Is(err, deviceauth.ErrUnauthenticated) {
		respondError(w, r, 401, "unauthenticated", "Authentication required")
	} else {
		respondError(w, r, 500, "internal", "Internal error")
	}
	return device, false
}

func receiptHandler(db *sql.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(correlationHeader, correlationID(r.Header))
		if r.Method != http.MethodPost {
			respondError(w, r, 404, "not_found", "Not found")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
		if err != nil {
			var limit *http.MaxBytesError
			if errors.As(err, &limit) {
				respondError(w, r, 413, "validation_failed", "Request body is too large")
			} else {
				respondError(w, r, 400, "validation_failed", "Request is invalid")
			}
			return
		}
		media, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if len(body) > 0 && (err != nil || media != "application/json" || (params["charset"] != "" && !strings.EqualFold(params["charset"], "utf-8"))) {
			respondError(w, r, 401, "unauthenticated", "Authentication required")
			return
		}
		if len(body) > 0 && !json.Valid(body) {
			respondError(w, r, 400, "validation_failed", "Request is invalid")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		r = r.WithContext(ctx)
		device, ok := authenticate(w, r, db, body)
		if !ok {
			return
		}
		input, err := receipts.Parse(body)
		if err != nil {
			respondError(w, r, 400, "validation_failed", "Request is invalid")
			return
		}
		err = receipts.Apply(ctx, db, device, r.PathValue("commandId"), input, time.Now())
		var conflict *receipts.ConflictError
		if errors.As(err, &conflict) {
			respondError(w, r, 409, "conflict", conflict.Error())
		} else if err != nil {
			respondError(w, r, 500, "internal", "Internal error")
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
	}
}

type messageChannels struct {
	mu      sync.Mutex
	devices map[string]map[chan struct{}]string
	gateway atomic.Pointer[messageEpoch]
}

func (c *messageChannels) subscribe(id, sessionID string, ch chan struct{}) func() {
	c.mu.Lock()
	if c.devices[id] == nil {
		c.devices[id] = make(map[chan struct{}]string)
	}
	c.devices[id][ch] = sessionID
	c.mu.Unlock()
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(c.devices[id], ch)
		if len(c.devices[id]) == 0 {
			delete(c.devices, id)
		}
	}
}

func (c *messageChannels) listen(notifications <-chan *pq.Notification) {
	for n := range notifications {
		c.mu.Lock()
		if n == nil {
			// LISTEN qayta ulandi. Orada yo‘qolgan ishoralar uchun saqlangan navbat qayta o‘qiladi.
			for _, subscribers := range c.devices {
				for ch := range subscribers {
					wake(ch)
				}
			}
		} else {
			for ch := range c.devices[n.Extra] {
				wake(ch)
			}
		}
		c.mu.Unlock()
	}
}

func wake(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (c *messageChannels) stream(db *sql.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(correlationHeader, correlationID(r.Header))
		if r.Method != http.MethodGet {
			respondError(w, r, 404, "not_found", "Not found")
			return
		}
		if !websocket.IsWebSocketUpgrade(r) || r.ContentLength != 0 || len(r.TransferEncoding) != 0 || len(r.Header.Values("Origin")) > 0 {
			respondError(w, r, 400, "validation_failed", "Request is invalid")
			return
		}
		authCtx, done := context.WithTimeout(r.Context(), 5*time.Second)
		device, ok := authenticate(w, r.WithContext(authCtx), db, nil)
		done()
		if !ok {
			return
		}
		// Imzolangan sessiya cheklangan. Yangi ulanish joriy enrollment bilan qayta tekshiriladi.
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		epoch := c.gateway.Load()
		if epoch == nil || epoch.ctx.Err() != nil {
			respondError(w, r, 503, "unavailable", "Gateway unavailable")
			return
		}
		unbind := context.AfterFunc(epoch.ctx, cancel)
		defer unbind()
		// So‘rovchi uzilib qolsa ham claim natijasini bilib, o‘z sessiyamizni bo‘shatamiz.
		claimCtx, endClaim := context.WithTimeout(epoch.ctx, 3*time.Second)
		session, err := receipts.ClaimMessageSession(claimCtx, db, epoch.ID, device)
		endClaim()
		if err != nil {
			switch {
			case errors.Is(err, receipts.ErrSessionBusy):
				respondError(w, r, 409, "conflict", "Device already connected")
			case errors.Is(err, deviceauth.ErrUnauthenticated):
				respondError(w, r, 401, "unauthenticated", "Authentication required")
			default:
				// COMMIT javobi yo‘qolsa ham ushbu avlodda egasiz band qator qolmasin.
				epoch.cancel()
				respondError(w, r, 503, "unavailable", "Gateway unavailable")
			}
			return
		}
		defer func() {
			releaseCtx, end := context.WithTimeout(context.Background(), 3*time.Second)
			defer end()
			if session.Release(releaseCtx, db) != nil {
				epoch.cancel()
			}
		}()
		ch := make(chan struct{}, 1)
		unsubscribe := c.subscribe(device.ID, session.ID, ch)
		defer unsubscribe()

		upgrader := websocket.Upgrader{HandshakeTimeout: 5 * time.Second}
		var conn *websocket.Conn
		attempted := false
		handshake, end := context.WithTimeout(ctx, 5*time.Second)
		err = session.WhileOwner(handshake, db, func() error {
			attempted = true
			var upgradeErr error
			conn, upgradeErr = upgrader.Upgrade(w, r, http.Header{correlationHeader: {w.Header().Get(correlationHeader)}})
			return upgradeErr
		})
		end()
		if err != nil {
			if errors.Is(err, receipts.ErrSessionLost) {
				respondError(w, r, 409, "conflict", "Session replaced")
			} else if !attempted {
				respondError(w, r, 503, "unavailable", "Gateway unavailable")
			}
			return
		}
		defer conn.Close()
		closeOnCancel := context.AfterFunc(ctx, func() { conn.Close() })
		defer closeOnCancel()
		conn.SetReadLimit(128)
		go func() {
			// Kanal bir tomonlama. Tasdiqlar alohida imzolangan HTTPS so‘rovida keladi.
			_, _, _ = conn.NextReader()
			cancel()
		}()
		lastID := ""
		for ctx.Err() == nil {
			queryCtx, stop := context.WithTimeout(ctx, 3*time.Second)
			msg, err := session.TakeMessage(queryCtx, db, time.Now())
			stop()
			if err != nil {
				return
			}
			if ctx.Err() == nil && msg != nil && msg.CommandID != lastID && time.Now().Before(msg.ExpiresAt) {
				writeCtx, endWrite := context.WithTimeout(ctx, 3*time.Second)
				written, err := session.WriteCurrent(writeCtx, db, msg, func() error {
					deadline, _ := writeCtx.Deadline()
					if msg.ExpiresAt.Before(deadline) {
						deadline = msg.ExpiresAt
					}
					if err := conn.SetWriteDeadline(deadline); err != nil {
						return err
					}
					return conn.WriteJSON(msg)
				})
				endWrite()
				if err != nil {
					return
				}
				if written {
					lastID = msg.CommandID
				} else {
					continue
				}
			}
			select {
			case <-ch:
			case <-ctx.Done():
			}
		}
	}
}
