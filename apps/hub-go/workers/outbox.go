package workers

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/media"
	"github.com/lib/pq"
)

// Outbox qiymatlari outbox.worker.ts bilan bir xil.
const (
	OutboxMaxAttempts = 10
	outboxBatch       = 100
	// Bitta batch’da bir vaqtda bajariladigan handler’lar: osilgan chaqiruv qolgan qatorlarni ushlab turmaydi.
	outboxConcurrency = 16
	// OutboxInterval yetkazish kechikishi ack p95 ≤1 s maqsadi ichida (spec §11).
	OutboxInterval = 250 * time.Millisecond
	maxBackoff     = 60 * time.Second
	// Claim lease: shu muddatda natija yozilmasa (jarayon o‘lgan) qator qayta olinadi.
	claimLease = 30 * time.Second
	// handlerTimeout bitta handler lease ichida tugashi shart (Nest REVOKE_TIMEOUT_MS): osilgan chaqiruv xato bo‘lib qayta uriniladi.
	handlerTimeout = 10 * time.Second
)

// PostgreSQL ishora kanallari. Outbox qatori yozilganda trigger OutboxChannel’ga ishora beradi (0046_message_notify.sql);
// notify.* handler’lari qurilma va xona ID larini barcha hub nusxalariga tarqatadi (kutuvchi boshqa nusxada bo‘lishi mumkin).
const (
	OutboxChannel  = "ns_outbox"
	DevicesChannel = "ns_notify_devices"
	RoomsChannel   = "ns_notify_rooms"
)

// Payload Nest OutboxPayload.
type Payload struct {
	DeviceIDs []string `json:"deviceIds"`
	RoomIDs   []string `json:"roomIds"`
	SessionID string   `json:"sessionId"`
	RoomName  string   `json:"roomName"`
}

// Handler bitta outbox qatorini bajaradi. At-least-once: handler idempotent bo‘lishi shart.
type Handler func(ctx context.Context, p Payload) error

// Outbox outbox.worker.ts: qatorlar qisqa tranzaksiyada `FOR UPDATE SKIP LOCKED` bilan claim lease (now + 30 s) qilib
// olinadi, handler’lar tranzaksiyasiz ishlaydi. Jarayon claim’dan keyin o‘lsa qator lease tugagach qayta olinadi.
// Har claim urinish hisoblanadi: har safar yiqiladigan qator ham 10 urinishdan keyin to‘xtaydi (parked).
// Faqat ro‘yxatdagi mavzular olinadi.
type Outbox struct {
	DB       *sql.DB
	Now      func() time.Time
	Handlers map[string]Handler
	kick     chan struct{}
}

// NewOutbox notify.* va media.close handler’lari bilan; remote.revoke faqat HandleRevoke bilan (shlyuzli Go).
// notify.rooms ishorasini (ns_notify_rooms) Go /events long-poll’i (eventsapi) tinglaydi; boshqa nusxadagi kutuvchi ham uyg‘onadi.
// rooms nil bo‘lsa ekran uzatish o‘chiq: media.close muvaffaqiyatli no‘l amal (Nest `closeRoom`: `if (config.media)`).
func NewOutbox(db *sql.DB, rooms media.RoomService) *Outbox {
	o := &Outbox{DB: db, kick: make(chan struct{}, 1)}
	o.Handlers = map[string]Handler{
		"notify.devices": func(ctx context.Context, p Payload) error { return notify(ctx, db, DevicesChannel, p.DeviceIDs) },
		"notify.rooms":   func(ctx context.Context, p Payload) error { return notify(ctx, db, RoomsChannel, p.RoomIDs) },
		"media.close": func(ctx context.Context, p Payload) error {
			if p.RoomName == "" {
				return errors.New("media.close without roomName")
			}
			if rooms == nil {
				return nil
			}
			return rooms.DeleteRoom(ctx, p.RoomName, o.now())
		},
	}
	return o
}

// HandleRevoke `remote.revoke` ni ro‘yxatga oladi: shlyuz soketlari (1008) va principal yopiladi (gateway.Gateway.Close).
// Noma’lum yoki allaqachon yopilgan sessiya muvaffaqiyat; vaqt tugasa (handlerTimeout) keyingi urinish o‘sha revoke’ni kutadi.
// Shlyuzsiz Go chaqirmaydi: qatorlar olinmaydi va MeshCentral’li NestJS egasi ularni bajara oladi (no‘l amal bilan
// «bajarildi» deb belgilansa NestJS yaratgan principal hech qachon o‘chmasdi).
func (o *Outbox) HandleRevoke(revoke func(ctx context.Context, sessionID string) error) {
	o.Handlers["remote.revoke"] = func(ctx context.Context, p Payload) error {
		if p.SessionID == "" {
			return errors.New("remote.revoke without sessionId")
		}
		err := revoke(ctx, p.SessionID)
		if ctx.Err() == context.DeadlineExceeded {
			return fmt.Errorf("Revoke timed out after %d ms", handlerTimeout.Milliseconds())
		}
		return err
	}
}

func notify(ctx context.Context, db *sql.DB, channel string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := db.ExecContext(ctx, `SELECT pg_notify($1, id) FROM unnest($2::text[]) AS id`, channel, pq.Array(ids))
	return err
}

func (o *Outbox) now() time.Time {
	if o.Now != nil {
		return o.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Kick outbox ishorasi kelganda: intervalni kutmasdan tick (ishlayotgan tick tugagach, kick yo‘qolmaydi).
func (o *Outbox) Kick() {
	select {
	case o.kick <- struct{}{}:
	default:
	}
}

// Run ishchini "outbox" qulfi ostida OutboxInterval bilan yuritadi; ctx tugaguncha qaytmaydi.
func (o *Outbox) Run(ctx context.Context) {
	run(ctx, o.DB, "outbox", OutboxInterval, o.kick, func(ctx context.Context) error {
		_, err := o.Tick(ctx, o.now())
		return err
	})
}

type outboxRow struct {
	id       int64
	topic    string
	payload  string
	attempts int // claim’dan oldingi qiymat
}

// Tick bitta batch: bajarilgan qatorlar soni. Natija yozuvidagi DB xatosi ham boshqa yo‘laklar tugashini kutadi.
func (o *Outbox) Tick(ctx context.Context, now time.Time) (int, error) {
	claimedUntil := now.Add(claimLease)
	rows, err := o.claim(ctx, now, claimedUntil)
	if err != nil {
		return 0, err
	}
	var mu sync.Mutex
	var processed, next int
	var failure error
	var wg sync.WaitGroup
	for range min(outboxConcurrency, len(rows)) {
		wg.Go(func() {
			for {
				mu.Lock()
				i := next
				next++
				mu.Unlock()
				// Lease tugagan bo‘lsa qolganlarini boshqa tick qayta olgan bo‘lishi mumkin: natija yozilmaydi.
				if i >= len(rows) || !o.now().Before(claimedUntil) {
					return
				}
				ok, err := o.run(ctx, rows[i], now, claimedUntil)
				mu.Lock()
				if ok {
					processed++
				}
				if err != nil && failure == nil {
					failure = err
				}
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	return processed, failure
}

func (o *Outbox) claim(ctx context.Context, now, claimedUntil time.Time) ([]outboxRow, error) {
	topics := make([]string, 0, len(o.Handlers))
	for topic := range o.Handlers {
		topics = append(topics, topic)
	}
	slices.Sort(topics)
	rows, err := o.DB.QueryContext(ctx, `
		WITH due AS (
			SELECT id FROM outbox
			WHERE processed_at IS NULL AND next_attempt_at <= $1 AND attempts < $3 AND topic = ANY($4)
			ORDER BY id LIMIT $5 FOR UPDATE SKIP LOCKED
		)
		UPDATE outbox o SET attempts = o.attempts + 1, next_attempt_at = $2 FROM due WHERE o.id = due.id
		RETURNING o.id, o.topic, o.payload::text, o.attempts - 1`,
		now, claimedUntil, OutboxMaxAttempts, pq.Array(topics), outboxBatch)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []outboxRow
	for rows.Next() {
		var r outboxRow
		if err := rows.Scan(&r.id, &r.topic, &r.payload, &r.attempts); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b outboxRow) int { return cmp.Compare(a.id, b.id) })
	return out, rows.Err()
}

// run Muvaffaqiyat har doim yoziladi (handler’lar idempotent). Xato esa faqat shu tick’ning claim’i hali amalda bo‘lsa:
// lease tugab qatorni boshqa tick olgan bo‘lsa, kechikkan xato uning lease’ini qisqartirmaydi.
func (o *Outbox) run(ctx context.Context, r outboxRow, now, claimedUntil time.Time) (bool, error) {
	handlerCtx, cancel := context.WithTimeout(ctx, handlerTimeout)
	err := o.handle(handlerCtx, r)
	cancel()
	if err == nil {
		_, err = o.DB.ExecContext(ctx, `UPDATE outbox SET processed_at = $2 WHERE id = $1 AND processed_at IS NULL`, r.id, now)
		return err == nil, err
	}
	message := []rune(err.Error())
	if len(message) > 200 {
		message = message[:200]
	}
	var parked bool
	err = o.DB.QueryRowContext(ctx, `UPDATE outbox SET last_error = $2, next_attempt_at = $3
		WHERE id = $1 AND processed_at IS NULL AND next_attempt_at = $4 RETURNING attempts >= $5`,
		r.id, string(message), now.Add(min(maxBackoff, time.Second<<r.attempts)), claimedUntil, OutboxMaxAttempts).Scan(&parked)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if parked {
		log.Printf("Outbox row %d parked after %d attempts", r.id, r.attempts+1)
	}
	return false, err
}

func (o *Outbox) handle(ctx context.Context, r outboxRow) error {
	handler := o.Handlers[r.topic]
	if handler == nil {
		return fmt.Errorf("No handler for topic %s", r.topic)
	}
	var p Payload
	if err := json.Unmarshal([]byte(r.payload), &p); err != nil {
		return err
	}
	return handler(ctx, p)
}
