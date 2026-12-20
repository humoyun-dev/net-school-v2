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
	devices map[string]*messageSession
}

type messageSession struct {
	wake        chan struct{}
	fingerprint string
	stop        context.CancelFunc
}

func (c *messageChannels) listen(notifications <-chan *pq.Notification) {
	for n := range notifications {
		c.mu.Lock()
		if n == nil {
			// LISTEN qayta ulandi. Orada yo‘qolgan ishoralar uchun saqlangan navbat qayta o‘qiladi.
			for _, session := range c.devices {
				wake(session.wake)
			}
		} else if session := c.devices[n.Extra]; session != nil {
			wake(session.wake)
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
		session := &messageSession{make(chan struct{}, 1), device.KeyFingerprint, cancel}
		c.mu.Lock()
		if previous := c.devices[device.ID]; previous != nil {
			if previous.fingerprint != device.KeyFingerprint {
				previous.stop()
			} else {
				c.mu.Unlock()
				respondError(w, r, 409, "conflict", "Device already connected")
				return
			}
		}
		c.devices[device.ID] = session
		c.mu.Unlock()
		defer func() {
			c.mu.Lock()
			if c.devices[device.ID] == session {
				delete(c.devices, device.ID)
			}
			c.mu.Unlock()
		}()

		upgrader := websocket.Upgrader{HandshakeTimeout: 5 * time.Second}
		conn, err := upgrader.Upgrade(w, r, http.Header{correlationHeader: {w.Header().Get(correlationHeader)}})
		if err != nil {
			return
		}
		defer conn.Close()
		conn.SetReadLimit(128)
		go func() {
			// Kanal bir tomonlama. Tasdiqlar alohida imzolangan HTTPS so‘rovida keladi.
			_, _, _ = conn.NextReader()
			cancel()
		}()
		reconcile := time.NewTicker(5 * time.Second)
		defer reconcile.Stop()
		lastID := ""
		for ctx.Err() == nil {
			queryCtx, stop := context.WithTimeout(ctx, 3*time.Second)
			msg, err := receipts.TakeMessage(queryCtx, db, device, time.Now())
			stop()
			if err != nil {
				return
			}
			if ctx.Err() == nil && msg != nil && msg.CommandID != lastID && time.Now().Before(msg.ExpiresAt) {
				if conn.SetWriteDeadline(time.Now().Add(3*time.Second)) != nil || conn.WriteJSON(msg) != nil {
					return
				}
				lastID = msg.CommandID
			}
			select {
			case <-session.wake:
			case <-reconcile.C:
			case <-ctx.Done():
			}
		}
	}
}
