package receipts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

type MessagePayload struct {
	Text string `json:"text"`
}

type Message struct {
	CommandID      string         `json:"commandId"`
	Sequence       string         `json:"sequence"`
	TargetDeviceID string         `json:"targetDeviceId"`
	LessonID       string         `json:"lessonId"`
	IssuedAt       time.Time      `json:"issuedAt"`
	ExpiresAt      time.Time      `json:"expiresAt"`
	Type           string         `json:"type"`
	Payload        MessagePayload `json:"payload"`
}

// Nest Date.toISOString() kabi vaqt doim UTC va uchta kasr raqami bilan beriladi.
func (m Message) MarshalJSON() ([]byte, error) {
	const millis = "2006-01-02T15:04:05.000Z"
	type fields Message
	return json.Marshal(struct {
		fields
		IssuedAt  string `json:"issuedAt"`
		ExpiresAt string `json:"expiresAt"`
	}{fields(m), m.IssuedAt.UTC().Format(millis), m.ExpiresAt.UTC().Format(millis)})
}

// Olish hamda kadrni yozish aynan bir xil dars, biriktirma va message.show doirasidan foydalanadi.
const messageTables = `
		FROM devices d
		JOIN lessons l ON l.room_id = d.room_id AND l.organization_id = d.organization_id
		              AND l.site_id = d.site_id AND l.status = 'active'
		JOIN lesson_devices ld ON ld.lesson_id = l.id AND ld.device_id = d.id
		                      AND ld.organization_id = d.organization_id AND ld.site_id = d.site_id
		                      AND ld.released_at IS NULL
		JOIN command_targets t ON t.device_id = d.id AND t.organization_id = d.organization_id
		JOIN commands c ON c.id = t.command_id AND c.lesson_id = l.id
		               AND c.organization_id = d.organization_id AND c.site_id = d.site_id`

const messageScope = `
		WHERE d.id = $1 AND d.organization_id = $2 AND d.site_id = $3 AND d.retired_at IS NULL
		  AND d.key_fingerprint = $5
		  AND c.type = 'message.show' AND c.issued_at <= $4 AND c.expires_at > $4
		  AND jsonb_typeof(c.payload->'text') = 'string'
		  AND c.payload = jsonb_build_object('text', c.payload->'text')
		  AND CASE WHEN octet_length(c.payload->>'text') BETWEEN 1 AND 1500 THEN
		      length(regexp_replace((c.payload->>'text') COLLATE "C", U&'[\+010000-\+10FFFF]', 'xx', 'g')) <= 500
		      ELSE false END`

var errDeliveryExpired = errors.New("qulfni kutish paytida xabar muddati tugadi")

// WriteCurrent faqat commit qilingan sent nishonni yozadi. Bekor qilish, ACK, kalit/egani
// almashtirish va darsdan chiqarish shu bitta chegaralangan kadr yozuvi bilan tartiblanadi.
func (s MessageSession) WriteCurrent(ctx context.Context, db *sql.DB, m *Message, write func() error) (bool, error) {
	d := s.Device
	if m == nil || m.Type != "message.show" || m.TargetDeviceID != d.ID || !time.Now().Before(m.ExpiresAt) {
		return false, nil
	}
	return guardedWrite(ctx, db, func(tx *sql.Tx) (bool, error) {
		var live bool
		err := tx.QueryRowContext(ctx, `
			WITH ready AS MATERIALIZED (
				SELECT s.gateway_id `+messageTables+`
				JOIN ns_message_sessions s ON s.device_id=d.id AND s.key_fingerprint=d.key_fingerprint
				  AND s.organization_id=d.organization_id AND s.site_id=d.site_id `+messageScope+`
				  AND s.gateway_id=$6 AND s.session_id=$7 AND t.status='sent' AND c.id=$8 AND l.id=$9
				  AND c.seq::text=$10 AND c.payload->>'text'=$11 AND c.issued_at=$12 AND c.expires_at=$13
				FOR SHARE OF d,s,l,ld,t,c
			)
			SELECT NOT pg_try_advisory_xact_lock_shared($14::int, gateway_id) FROM ready`,
			d.ID, d.OrganizationID, d.SiteID, time.Now(), d.KeyFingerprint, s.GatewayID, s.ID, m.CommandID,
			m.LessonID, m.Sequence, m.Payload.Text, m.IssuedAt, m.ExpiresAt, gatewayNamespace).Scan(&live)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		if err == nil && !live {
			return false, ErrSessionLost
		}
		return time.Now().Before(m.ExpiresAt), err
	}, write)
}

// TakeMessage faol biriktirmadagi eng eski xabarni beradi. Ack kelguncha sent xabar navbat boshida qoladi.
func (s MessageSession) TakeMessage(ctx context.Context, db *sql.DB, now time.Time) (*Message, error) {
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

func (s MessageSession) takeMessageAt(ctx context.Context, db *sql.DB, now time.Time) (*Message, error) {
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

	var m Message
	var status, roomID string
	// Ruxsat qatorlari tranzaksiya oxirigacha o'zgarmaydi. SKIP LOCKED eski xabarni chetlab o'tishi mumkin.
	// Zod matn uzunligini UTF-16 bo'yicha sanaydi: BMP tashqarisidagi belgi ikki birlik egallaydi.
	err = tx.QueryRowContext(ctx, `
		SELECT c.id, c.seq::text, d.id, l.id, c.issued_at, c.expires_at, c.type,
		       c.payload->>'text', t.status, d.room_id`+messageTables+messageScope+`
		  AND t.status IN ('pending', 'sent')
		ORDER BY c.seq LIMIT 1
		FOR SHARE OF d, l, ld FOR UPDATE OF t`,
		device.ID, device.OrganizationID, device.SiteID, now, device.KeyFingerprint).Scan(
		&m.CommandID, &m.Sequence, &m.TargetDeviceID, &m.LessonID, &m.IssuedAt, &m.ExpiresAt, &m.Type,
		&m.Payload.Text, &status, &roomID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	m.IssuedAt = m.IssuedAt.UTC()
	m.ExpiresAt = m.ExpiresAt.UTC()
	if status == "pending" {
		at := now.Truncate(time.Millisecond)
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
	}
	// Target yoki xona lock'ini kutish TTL ni uzaytirmaydi. Rollback'dan so'ng navbat yangi vaqt bilan tekshiriladi.
	if !m.ExpiresAt.After(now.Add(time.Since(started))) {
		return nil, errDeliveryExpired
	}
	// Target yoki outbox kutilayotganda nazorat ulanishi uzilgan bo‘lsa, sent ham rollback bo‘ladi.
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
	return &m, nil
}
