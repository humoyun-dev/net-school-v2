package receipts

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

// redeliverAfter tasdiqlangan file.deliver shuncha vaqt natijasiz qolsa qayta beriladi (Nest REDELIVER_AFTER_MS).
const redeliverAfter = 60 * time.Second

// DeviceCommand v1 `deviceCommandSchema`: long-poll javobidagi element va WSS kadri (maydon tartibi Nest’dagidek).
// Payload saqlangan jsonb, Nest kabi qayta tekshirilmaydi.
type DeviceCommand struct {
	CommandID      string     `json:"commandId"`
	Sequence       string     `json:"sequence"`
	TargetDeviceID string     `json:"targetDeviceId"`
	LessonID       string     `json:"lessonId"`
	IssuedAt       httpx.Time `json:"issuedAt"`
	ExpiresAt      httpx.Time `json:"expiresAt"`
	Type           string     `json:"type"`
	Payload        any        `json:"payload"`

	payload string // jsonb matni: kadr yozishdan oldin aynan shu buyruq ekani tekshiriladi
	status  string // olishdan keyingi holat: sent yoki qayta berilgan acknowledged
}

// Redelivery qayta berilgan (tasdiqlangan, natijasiz) file.deliver: bitta ulanishda ham qayta yoziladi.
func (m *DeviceCommand) Redelivery() bool { return m.status == "acknowledged" }

func (m *DeviceCommand) expiresAt() time.Time { return time.Time(m.ExpiresAt) }

// Deliverable Nest `#take` sharti (t, c, l = command_targets, commands, lessons; at — vaqt ifodasi): muddati o‘tmagan
// pending/sent nishon, 60 soniyadan beri natijasiz tasdiqlangan file.deliver va faol dars. Yopilgan darsdan faqat qayta
// yuklash ogohlantirishi (message.show) boradi, qolganlari dars bilan bekor qilingan. Long-poll, WSS va uyg‘otish bir xil.
func Deliverable(at string) string {
	return strings.NewReplacer("$at", at).Replace(`(t.status IN ('pending', 'sent')
		     OR (t.status = 'acknowledged' AND c.type = 'file.deliver' AND t.updated_at <= $at - interval '60 seconds'))
		AND c.expires_at > $at AND (l.status = 'active' OR c.type = 'message.show')`)
}

const commandColumns = `c.id, c.seq::text, c.lesson_id, c.issued_at, c.expires_at, c.type, c.payload::text, t.status`

// scanCommand commandColumns ni o‘qiydi; extra — so‘rovdagi keyingi ustunlar.
func scanCommand(r interface{ Scan(...any) error }, deviceID string, extra ...any) (*DeviceCommand, error) {
	m := DeviceCommand{TargetDeviceID: deviceID}
	var issued, expires time.Time
	if err := r.Scan(append([]any{&m.CommandID, &m.Sequence, &m.LessonID, &issued, &expires, &m.Type, &m.payload, &m.status}, extra...)...); err != nil {
		return nil, err
	}
	m.IssuedAt, m.ExpiresAt = httpx.Time(issued), httpx.Time(expires)
	payload, err := jsonord.Parse([]byte(m.payload))
	if err != nil {
		return nil, err
	}
	m.Payload = payload
	return &m, nil
}

// Take Nest `#take` (long-poll): qurilmaning yetkaziladigan buyruqlari seq tartibida. pending → sent (har biriga voqea va
// notify.rooms), qayta berilgan file.deliver’ning updated_at yangilanadi (keyingi daqiqagacha jim). Nishon qulfidan keyin
// shart qayta tekshiriladi: dars tugashi yoki muddat bilan poygada bekor qilingan nishon yetkazilmaydi.
func Take(ctx context.Context, db *sql.DB, deviceID string, now time.Time) ([]*DeviceCommand, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `
		SELECT `+commandColumns+`, l.room_id, c.organization_id, c.site_id
		FROM command_targets t JOIN commands c ON c.id = t.command_id JOIN lessons l ON l.id = c.lesson_id
		WHERE t.device_id = $2 AND `+Deliverable("$1::timestamptz")+`
		ORDER BY c.seq FOR UPDATE OF t`, now, deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type fresh struct {
		m               *DeviceCommand
		room, org, site string
	}
	out := []*DeviceCommand{}
	var sent []fresh
	var redelivered, sentIDs, rooms []string
	for rows.Next() {
		var f fresh
		if f.m, err = scanCommand(rows, deviceID, &f.room, &f.org, &f.site); err != nil {
			return nil, err
		}
		out = append(out, f.m)
		switch f.m.status {
		case "acknowledged":
			redelivered = append(redelivered, f.m.CommandID)
		case "pending":
			sent = append(sent, f)
			sentIDs = append(sentIDs, f.m.CommandID)
			rooms = append(rooms, f.room)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(redelivered) > 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE command_targets SET updated_at = $1 WHERE device_id = $2 AND command_id = ANY($3::uuid[])`,
			now, deviceID, pq.Array(redelivered)); err != nil {
			return nil, err
		}
	}
	if len(sent) > 0 {
		if err := events.LockRooms(ctx, tx, rooms...); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE command_targets SET status = 'sent', sent_at = $1, updated_at = $1
			WHERE device_id = $2 AND status = 'pending' AND command_id = ANY($3::uuid[])`, now, deviceID, pq.Array(sentIDs)); err != nil {
			return nil, err
		}
		for _, f := range sent {
			if err := events.Append(ctx, tx, events.Event{OrganizationID: f.org, SiteID: f.site, RoomID: f.room, LessonID: &f.m.LessonID,
				Type: "command.target_updated", Data: map[string]any{"commandId": f.m.CommandID, "deviceId": deviceID, "status": "sent"}}, now); err != nil {
				return nil, err
			}
			if err := events.Enqueue(ctx, tx, f.org, "notify.rooms", map[string]any{"roomIds": []string{f.room}}, now); err != nil {
				return nil, err
			}
		}
	}
	return out, tx.Commit()
}

var errDeliveryExpired = errors.New("qulfni kutish paytida buyruq muddati tugadi")

// WriteCurrent faqat commit qilingan va hali shu holatdagi nishonni yozadi. Bekor qilish, ACK, kalit/egani almashtirish
// va dars tugashi shu bitta chegaralangan kadr yozuvi bilan tartiblanadi.
func (s MessageSession) WriteCurrent(ctx context.Context, db *sql.DB, m *DeviceCommand, write func() error) (bool, error) {
	d := s.Device
	if m == nil || m.TargetDeviceID != d.ID || !time.Now().Before(m.expiresAt()) {
		return false, nil
	}
	return guardedWrite(ctx, db, func(tx *sql.Tx) (bool, error) {
		var live bool
		err := tx.QueryRowContext(ctx, `
			WITH ready AS MATERIALIZED (
				SELECT s.gateway_id FROM devices d
				JOIN ns_message_sessions s ON s.device_id = d.id AND s.key_fingerprint = d.key_fingerprint
				  AND s.organization_id = d.organization_id AND s.site_id = d.site_id
				JOIN command_targets t ON t.device_id = d.id AND t.organization_id = d.organization_id
				JOIN commands c ON c.id = t.command_id AND c.organization_id = d.organization_id AND c.site_id = d.site_id
				JOIN lessons l ON l.id = c.lesson_id
				WHERE d.id = $2 AND d.organization_id = $3 AND d.site_id = $4 AND d.retired_at IS NULL AND d.key_fingerprint = $5
				  AND c.expires_at > $1 AND (l.status = 'active' OR c.type = 'message.show')
				  AND s.gateway_id = $6 AND s.session_id = $7 AND t.status = $8 AND c.id = $9 AND l.id = $10
				  AND c.seq::text = $11 AND c.type = $12 AND c.payload = $13::jsonb AND c.issued_at = $14 AND c.expires_at = $15
				FOR SHARE OF d, s, l, t, c
			)
			SELECT NOT pg_try_advisory_xact_lock_shared($16::int, gateway_id) FROM ready`,
			time.Now(), d.ID, d.OrganizationID, d.SiteID, d.KeyFingerprint, s.GatewayID, s.ID, m.status, m.CommandID,
			m.LessonID, m.Sequence, m.Type, m.payload, time.Time(m.IssuedAt), m.expiresAt(), gatewayNamespace).Scan(&live)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		if err == nil && !live {
			return false, ErrSessionLost
		}
		return time.Now().Before(m.expiresAt()), err
	}, write)
}

// TakeMessage WSS uchun navbat boshini beradi (long-poll bilan bir xil shart). Ack kelguncha sent buyruq navbat boshida qoladi.
func (s MessageSession) TakeMessage(ctx context.Context, db *sql.DB, now time.Time) (*DeviceCommand, error) {
	started := time.Now()
	at := now
	for {
		m, err := s.takeMessageAt(ctx, db, at)
		if err != errDeliveryExpired {
			return m, err
		}
		at = now.Add(time.Since(started))
	}
}

func (s MessageSession) takeMessageAt(ctx context.Context, db *sql.DB, now time.Time) (*DeviceCommand, error) {
	device := s.Device
	started := time.Now()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := s.lock(ctx, tx); err != nil {
		return nil, err
	}

	var roomID string
	// Qurilma va dars qatorlari tranzaksiya oxirigacha o‘zgarmaydi. SKIP LOCKED eski buyruqni chetlab o‘tishi mumkin edi.
	m, err := scanCommand(tx.QueryRowContext(ctx, `
		SELECT `+commandColumns+`, l.room_id
		FROM devices d
		JOIN command_targets t ON t.device_id = d.id AND t.organization_id = d.organization_id
		JOIN commands c ON c.id = t.command_id AND c.organization_id = d.organization_id AND c.site_id = d.site_id
		JOIN lessons l ON l.id = c.lesson_id
		WHERE d.id = $2 AND d.organization_id = $3 AND d.site_id = $4 AND d.retired_at IS NULL AND d.key_fingerprint = $5
		  AND `+Deliverable("$1::timestamptz")+`
		ORDER BY c.seq LIMIT 1
		FOR SHARE OF d, l FOR UPDATE OF t`,
		now, device.ID, device.OrganizationID, device.SiteID, device.KeyFingerprint), device.ID, &roomID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	at := now.Truncate(time.Millisecond)
	switch m.status {
	case "pending":
		err = tx.QueryRowContext(ctx, `
			UPDATE command_targets SET status = 'sent',
			       sent_at = greatest(updated_at, $1), updated_at = greatest(updated_at, $1)
			WHERE command_id = $2 AND device_id = $3 AND organization_id = $4 AND status = 'pending'
			RETURNING updated_at`,
			at, m.CommandID, device.ID, device.OrganizationID).Scan(&at)
		if err != nil {
			return nil, err
		}
		if err = appendTargetUpdate(ctx, tx, device, roomID, m.LessonID, m.CommandID, "sent", at); err != nil {
			return nil, err
		}
		m.status = "sent"
	case "acknowledged":
		// Qayta berilgan yetkazish keyingi daqiqagacha jim (Nest kabi).
		if _, err = tx.ExecContext(ctx, `UPDATE command_targets SET updated_at = greatest(updated_at, $1)
			WHERE command_id = $2 AND device_id = $3 AND organization_id = $4 AND status = 'acknowledged'`,
			at, m.CommandID, device.ID, device.OrganizationID); err != nil {
			return nil, err
		}
	}
	// Nishon yoki xona lock'ini kutish TTL ni uzaytirmaydi. Rollback'dan so'ng navbat yangi vaqt bilan tekshiriladi.
	if !m.expiresAt().After(now.Add(time.Since(started))) {
		return nil, errDeliveryExpired
	}
	// Nishon yoki outbox kutilayotganda nazorat ulanishi uzilgan bo‘lsa, sent ham rollback bo‘ladi.
	var dead bool
	if err := tx.QueryRowContext(ctx, "SELECT pg_try_advisory_xact_lock_shared($1::int,$2::int)", gatewayNamespace, s.GatewayID).Scan(&dead); err != nil {
		return nil, err
	}
	if dead {
		return nil, ErrSessionLost
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return m, nil
}
