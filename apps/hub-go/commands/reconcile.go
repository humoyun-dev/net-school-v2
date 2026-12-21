package commands

import (
	"context"
	"database/sql"
	"log"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/receipts"
	"github.com/lib/pq"
)

const reconcileBatchSize = 1024

type messageSubscriber struct {
	deviceID  string
	sessionID string
}

type messageQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// StartReconciler yo‘qolgan PostgreSQL ishoralarini to‘ldiradi: WSS sessiyalari har 5 soniyada tekshiriladi.
// Har bir shlyuzda bitta taymer bor. So‘rov ishlamasa, keyingi davrda yana tekshiriladi.
func (c *Channels) StartReconciler(parent context.Context, db *sql.DB) func() {
	ctx, stop := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				poll, cancel := context.WithTimeout(ctx, 3*time.Second)
				err := c.reconcile(poll, db)
				cancel()
				if err != nil && ctx.Err() == nil {
					log.Print("Xabar navbatini davriy tekshirish yakunlanmadi.")
				}
			}
		}
	}()
	return func() { stop(); <-done }
}

func (c *Channels) reconcile(ctx context.Context, db messageQueryer) error {
	c.mu.Lock()
	active := make([]messageSubscriber, 0, len(c.devices))
	for deviceID, channels := range c.devices {
		for _, sessionID := range channels {
			// Long-poll kutuvchisi ko‘pi bilan 25 soniya yashaydi, uni faqat ishora uyg‘otadi.
			if sessionID != "" {
				active = append(active, messageSubscriber{deviceID, sessionID})
			}
		}
	}
	c.mu.Unlock()

	for batch := range slices.Chunk(active, reconcileBatchSize) {
		if err := c.reconcileBatch(ctx, db, batch); err != nil {
			return err
		}
	}
	return nil
}

func (c *Channels) reconcileBatch(ctx context.Context, db messageQueryer, batch []messageSubscriber) error {
	devices := make([]string, len(batch))
	sessions := make([]string, len(batch))
	for i, sub := range batch {
		devices[i], sessions[i] = sub.deviceID, sub.sessionID
	}
	// Bu so‘rov faqat uyg‘otish uchun. Egalik va nishonning to‘liq tekshiruvi TakeMessage ichida.
	rows, err := db.QueryContext(ctx, `
		SELECT a.device_id, a.session_id
		FROM unnest($1::uuid[], $2::uuid[]) AS a(device_id, session_id)
		LEFT JOIN ns_message_sessions s ON s.device_id=a.device_id AND s.session_id=a.session_id
		LEFT JOIN devices d ON d.id=s.device_id AND d.retired_at IS NULL
		  AND d.key_fingerprint=s.key_fingerprint AND d.organization_id=s.organization_id AND d.site_id=s.site_id
		WHERE d.id IS NULL OR EXISTS (
			SELECT FROM command_targets t JOIN commands c ON c.id=t.command_id JOIN lessons l ON l.id=c.lesson_id
			WHERE t.device_id=a.device_id AND `+receipts.Deliverable("now()")+`
		)`, pq.Array(devices), pq.Array(sessions))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var deviceID, sessionID string
		if err := rows.Scan(&deviceID, &sessionID); err != nil {
			return err
		}
		// So‘rov bajarilguncha o‘zgargan obuna eski sessiyaning ishorasini olmaydi.
		c.mu.Lock()
		for ch, token := range c.devices[deviceID] {
			if token == sessionID {
				wake(ch)
			}
		}
		c.mu.Unlock()
	}
	return rows.Err()
}
