package commands

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/receipts"
)

func respondError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	httpx.FailStatus(w, r, status, code, message, "")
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

// stream `GET /device/messages/ws`: imzolangan WSS orqali long-poll yetkazadigan barcha buyruqlar bittadan, ack kelguncha
// navbat boshi qoladi. Har qurilmada bitta WSS sessiyasi (boshqa shlyuzdagi parallel ulanish 409).
func (c *Channels) stream(db *sql.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// "GET" naqshi HEAD ga ham mos keladi. Kanal faqat GET bilan ochiladi.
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
			conn, upgradeErr = upgrader.Upgrade(w, r, http.Header{httpx.CorrelationHeader: {w.Header().Get(httpx.CorrelationHeader)}})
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
			// Qayta berilgan file.deliver shu ulanishda ham yoziladi; sent buyruq esa bir marta.
			if ctx.Err() == nil && msg != nil && (msg.CommandID != lastID || msg.Redelivery()) && time.Now().Before(time.Time(msg.ExpiresAt)) {
				frame, err := jsonord.Marshal(msg)
				if err != nil {
					return
				}
				writeCtx, endWrite := context.WithTimeout(ctx, 3*time.Second)
				written, err := session.WriteCurrent(writeCtx, db, msg, func() error {
					deadline, _ := writeCtx.Deadline()
					if expires := time.Time(msg.ExpiresAt); expires.Before(deadline) {
						deadline = expires
					}
					if err := conn.SetWriteDeadline(deadline); err != nil {
						return err
					}
					return conn.WriteMessage(websocket.TextMessage, frame)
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
