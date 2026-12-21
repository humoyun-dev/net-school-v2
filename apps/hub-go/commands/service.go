// Package commands o‘qituvchi buyruqlari va qurilma buyruq kanali (apps/api/src/modules/commands): `POST /lessons/:id/commands`,
// `GET /commands/:id`, `GET /device/commands` (long-poll), qurilma tasdig‘i va `GET /device/messages/ws`.
package commands

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
	"github.com/lib/pq"
)

const (
	defaultTTL = 60 * time.Second
	// staleAfter packages/domain companionPresence: shundan eski heartbeat — offline.
	staleAfter = 30 * time.Second
)

// capability packages/domain COMMAND_CAPABILITY.
var capability = map[string]string{
	"message.show":   "classroom.message",
	"overlay.lock":   "classroom.overlay",
	"overlay.unlock": "classroom.overlay",
	"file.deliver":   "classroom.files",
}

// Service commands.service.ts. Now nil bo‘lsa soat vaqti (millisekundgacha kesiladi, Date kabi).
type Service struct {
	DB  *sql.DB
	Now func() time.Time
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Target contracts `commandTargetSchema`.
type Target struct {
	DeviceID  string     `json:"deviceId"`
	Status    string     `json:"status"`
	Reason    *string    `json:"reason"`
	UpdatedAt httpx.Time `json:"updatedAt"`
}

// Summary har holat bo‘yicha son (Nest STATUSES tartibida); umumiy "success" yo‘q.
type Summary struct {
	Pending      int `json:"pending"`
	Sent         int `json:"sent"`
	Acknowledged int `json:"acknowledged"`
	Succeeded    int `json:"succeeded"`
	Failed       int `json:"failed"`
	Expired      int `json:"expired"`
	Cancelled    int `json:"cancelled"`
}

// Command contracts `commandSchema`; maydon tartibi Nest `view` dagidek (ETag shunga bog‘liq).
type Command struct {
	ID        string     `json:"id"`
	LessonID  string     `json:"lessonId"`
	Type      string     `json:"type"`
	Sequence  string     `json:"sequence"`
	IssuedAt  httpx.Time `json:"issuedAt"`
	ExpiresAt httpx.Time `json:"expiresAt"`
	Targets   []Target   `json:"targets"`
	Summary   Summary    `json:"summary"`
}

// IssueInput `issueCommandRequestSchema` natijasi. TargetDeviceIDs nil — maydon yo‘q (butun dars).
type IssueInput struct {
	Type            string
	Payload         map[string]any
	TargetDeviceIDs []string
	TTLSeconds      *int
}

// request idempotency hash’i uchun zod chiqishi: faqat kelgan maydonlar.
func (in IssueInput) request() map[string]any {
	out := map[string]any{"type": in.Type, "payload": in.Payload}
	if in.TargetDeviceIDs != nil {
		out["targetDeviceIds"] = in.TargetDeviceIDs
	}
	if in.TTLSeconds != nil {
		out["ttlSeconds"] = float64(*in.TTLSeconds)
	}
	return out
}

// errNoTargets a’zosiz darsga unlock: Nest bo‘sh nishon ro‘yxatini insert qilib drizzle xatosini oladi (500), Go ham 500.
var errNoTargets = errors.New("commands: a’zosiz darsga buyruq nishonsiz qoldi")

type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type lessonRow struct{ id, organizationID, siteID, roomID, teacherUserID string }

// Issue POST /lessons/:lessonId/commands. 202: qabul qilindi, qurilmada bajarildi degani emas (spec §9).
func (s *Service) Issue(ctx context.Context, a *access.Actor, corr, lessonID, key string, in IssueInput) (int, json.RawMessage, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	var l lessonRow
	err := sql.ErrNoRows
	if httpx.IsUUID(lessonID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, teacher_user_id FROM lessons WHERE id = $1 AND organization_id = $2`,
			lessonID, a.OrganizationID).Scan(&l.id, &l.organizationID, &l.siteID, &l.roomID, &l.teacherUserID)
	}
	if err == sql.ErrNoRows {
		return 0, nil, access.Deny(ctx, s.DB, a, corr, "command.issue", audit.Target{TargetType: "lesson", TargetID: lessonID}, nil)
	}
	if err != nil {
		return 0, nil, err
	}
	if err := access.Require(ctx, s.DB, a, corr, "command.issue",
		access.Target{OrganizationID: l.organizationID, SiteID: &l.siteID, RoomID: l.roomID, OwnerUserID: l.teacherUserID},
		audit.Target{TargetType: "lesson", TargetID: l.id}); err != nil {
		return 0, nil, err
	}
	// Takroriy so‘rov (masalan dars tugagach tarmoq qayta urinishi) a’zolik tekshiruvidan oldin saqlangan javobni oladi.
	scope := "POST /lessons/" + l.id + "/commands"
	request := in.request()
	stored, err := idempotency.Replay(ctx, s.DB, a.UserID, scope, key, request)
	if err != nil || stored != nil {
		if stored != nil {
			return stored.Status, stored.Body, nil
		}
		return 0, nil, err
	}
	if in.TargetDeviceIDs != nil {
		// Faqat shu darsdagi qurilmalar; tekshiruv tranzaksiyadan oldin, chunki rad etish auditi alohida yoziladi.
		members, err := members(ctx, s.DB, l.id, false)
		if err != nil {
			return 0, nil, err
		}
		for _, id := range in.TargetDeviceIDs {
			if !slices.Contains(members, id) {
				return 0, nil, access.Deny(ctx, s.DB, a, corr, "command.issue", audit.Target{TargetType: "device", TargetID: id}, &l.siteID)
			}
		}
	}
	return idempotency.Run(ctx, s.DB, a.UserID, scope, key, request, 202, func(tx *sql.Tx) (any, error) {
		return s.issue(ctx, tx, a, corr, &l, in)
	})
}

func (s *Service) issue(ctx context.Context, tx *sql.Tx, a *access.Actor, corr string, l *lessonRow, in IssueInput) (any, error) {
	var status string
	if err := tx.QueryRowContext(ctx, `SELECT status FROM lessons WHERE id = $1 FOR SHARE`, l.id).Scan(&status); err != nil {
		return nil, err
	}
	if status != "active" {
		return nil, &httpx.APIError{Code: "conflict", Message: "Lesson has ended"}
	}
	// A’zolik qatorlari FOR NO KEY UPDATE (device_id tartibida): qurilmani xonadan ko‘chirish (#leaveLesson: UPDATE
	// lesson_devices, so‘ng shu tranzaksiyada nishonlarni bekor qilish) shu buyruq commit bo‘lguncha kutadi va uning nishonlarini
	// ham bekor qiladi; ko‘chirish oldinroq bo‘lsa, qator qayta tekshiriladi va chiqqan qurilma nishon bo‘lmaydi. FOR SHARE emas:
	// ikki overlay buyrug‘i ikkalasi ham share olib, keyin applyOverlay UPDATE’ida bir-birini kutib deadlock (40P01) bo‘lardi;
	// shu qulf bilan bir darsdagi buyruqlar navbatga turadi. Nest’da bu poyga ochiq (javob baytlari bir xil).
	// shortcut: bekor qilish NestJS devices.service.ts da; Task 11 qurilmani ko‘chirish/retire’ni ko‘chirganda shu sweep
	// (a’zolikni yopish + ochiq nishonlarni bekor qilish bitta tranzaksiyada) birga ko‘chishi shart.
	members, err := members(ctx, tx, l.id, true)
	if err != nil {
		return nil, err
	}
	targetIDs := members
	if in.TargetDeviceIDs != nil {
		targetIDs = slices.DeleteFunc(slices.Clone(in.TargetDeviceIDs), func(id string) bool { return !slices.Contains(members, id) })
	}
	now := s.now()
	gates, err := gate(ctx, tx, in.Type, targetIDs, now)
	if err != nil {
		return nil, err
	}
	pending := []string{}
	online := false
	for _, g := range gates {
		if g.status == "pending" {
			pending = append(pending, g.deviceID)
			online = online || g.online
		}
	}
	// Unlock xavfsiz yo‘nalish: offline yoki qodir bo‘lmagan sinf uchun ham istalgan holat yoziladi.
	unlock := in.Type == "overlay.unlock"
	if !unlock && len(pending) == 0 {
		return nil, &httpx.APIError{Code: "capability_unavailable"}
	}
	if !unlock && !online {
		return nil, &httpx.APIError{Code: "device_offline"}
	}
	payload, err := jsonord.Marshal(in.Payload)
	if err != nil {
		return nil, err
	}
	ttl := defaultTTL
	if in.TTLSeconds != nil {
		ttl = time.Duration(*in.TTLSeconds) * time.Second
	}
	var id string
	var seq int64
	if err := tx.QueryRowContext(ctx, `INSERT INTO commands (organization_id, site_id, lesson_id, issued_by, type, payload, issued_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING id, seq`,
		l.organizationID, l.siteID, l.id, a.UserID, in.Type, string(payload), now, now.Add(ttl)).Scan(&id, &seq); err != nil {
		return nil, err
	}
	if len(gates) == 0 {
		return nil, errNoTargets
	}
	devices, statuses, reasons := make([]string, len(gates)), make([]string, len(gates)), make([]string, len(gates))
	for i, g := range gates {
		devices[i], statuses[i], reasons[i] = g.deviceID, g.status, g.reason
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO command_targets (command_id, device_id, organization_id, status, reason, updated_at, finished_at)
		SELECT $1, d, $2, st, NULLIF(r, ''), $3, CASE WHEN st = 'failed' THEN $3::timestamptz END
		FROM unnest($4::uuid[], $5::text[], $6::text[]) AS x(d, st, r)`,
		id, l.organizationID, now, pq.Array(devices), pq.Array(statuses), pq.Array(reasons)); err != nil {
		return nil, err
	}
	slices.Sort(pending)
	switch in.Type {
	case "overlay.lock":
		err = applyOverlay(ctx, tx, l.id, pending, true, seq)
	case "overlay.unlock":
		err = applyOverlay(ctx, tx, l.id, targetIDs, false, seq)
	}
	if err != nil {
		return nil, err
	}
	if err := events.Append(ctx, tx, events.Event{OrganizationID: l.organizationID, SiteID: l.siteID, RoomID: l.roomID, LessonID: &l.id,
		Type: "command.created", Data: map[string]any{"commandId": id, "type": in.Type, "targets": len(gates), "pending": len(pending)}}, now); err != nil {
		return nil, err
	}
	if err := events.Enqueue(ctx, tx, l.organizationID, "notify.devices", map[string]any{"deviceIds": pending}, now); err != nil {
		return nil, err
	}
	if err := events.Enqueue(ctx, tx, l.organizationID, "notify.rooms", map[string]any{"roomIds": []string{l.roomID}}, now); err != nil {
		return nil, err
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &l.organizationID, SiteID: &l.siteID, ActorUserID: &a.UserID,
		Action: "command.issue", TargetType: "command", TargetID: id, Result: "succeeded",
		Details: map[string]any{"type": in.Type, "targetCount": len(gates)}}, corr); err != nil {
		return nil, err
	}
	return view(ctx, tx, id)
}

// Get GET /commands/:commandId: begona va noma’lum buyruq bir xil rad etiladi, so‘ng dars `command.read` bilan.
func (s *Service) Get(ctx context.Context, a *access.Actor, corr, commandID string) (*Command, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	var id, lessonID string
	err := sql.ErrNoRows
	if httpx.IsUUID(commandID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, lesson_id FROM commands WHERE id = $1 AND organization_id = $2`, commandID, a.OrganizationID).Scan(&id, &lessonID)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, "command.read", audit.Target{TargetType: "command", TargetID: commandID}, nil)
	}
	if err != nil {
		return nil, err
	}
	if err := (&lessons.Service{DB: s.DB}).Readable(ctx, a, corr, lessonID, "command.read"); err != nil {
		return nil, err
	}
	return view(ctx, s.DB, id)
}

// view Nest `view`: har nishon alohida (deviceId tartibida), summary har holat sonini beradi.
func view(ctx context.Context, q queryer, id string) (*Command, error) {
	c := Command{Targets: []Target{}}
	var issued, expires time.Time
	if err := q.QueryRowContext(ctx, `SELECT id, lesson_id, type, seq::text, issued_at, expires_at FROM commands WHERE id = $1`, id).
		Scan(&c.ID, &c.LessonID, &c.Type, &c.Sequence, &issued, &expires); err != nil {
		return nil, err
	}
	c.IssuedAt, c.ExpiresAt = httpx.Time(issued), httpx.Time(expires)
	rows, err := q.QueryContext(ctx, `SELECT device_id, status, reason, updated_at FROM command_targets WHERE command_id = $1 ORDER BY device_id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := map[string]*int{"pending": &c.Summary.Pending, "sent": &c.Summary.Sent, "acknowledged": &c.Summary.Acknowledged,
		"succeeded": &c.Summary.Succeeded, "failed": &c.Summary.Failed, "expired": &c.Summary.Expired, "cancelled": &c.Summary.Cancelled}
	for rows.Next() {
		var t Target
		var reason sql.NullString
		var updated time.Time
		if err := rows.Scan(&t.DeviceID, &t.Status, &reason, &updated); err != nil {
			return nil, err
		}
		if reason.Valid {
			t.Reason = &reason.String
		}
		t.UpdatedAt = httpx.Time(updated)
		*counts[t.Status]++
		c.Targets = append(c.Targets, t)
	}
	return &c, rows.Err()
}

func members(ctx context.Context, q queryer, lessonID string, lock bool) ([]string, error) {
	query := `SELECT device_id FROM lesson_devices WHERE lesson_id = $1 AND released_at IS NULL`
	if lock {
		query += ` ORDER BY device_id FOR NO KEY UPDATE`
	}
	rows, err := q.QueryContext(ctx, query, lessonID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

type targetGate struct {
	deviceID, status, reason string
	online                   bool
}

// gate Nest `#gate`: capability hisobotidan (packages/domain gateTarget) boshlang‘ich holat va heartbeat bo‘yicha online.
func gate(ctx context.Context, q queryer, kind string, deviceIDs []string, now time.Time) ([]targetGate, error) {
	if len(deviceIDs) == 0 {
		return nil, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT d.id, d.last_heartbeat_at, c.report::text FROM devices d
		LEFT JOIN device_capabilities c ON c.device_id = d.id WHERE d.id = ANY($1::uuid[])`, pq.Array(deviceIDs))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []targetGate
	for rows.Next() {
		var g targetGate
		var heartbeat sql.NullTime
		var report sql.NullString
		if err := rows.Scan(&g.deviceID, &heartbeat, &report); err != nil {
			return nil, err
		}
		g.online = heartbeat.Valid && now.Sub(heartbeat.Time.Truncate(time.Millisecond)) < staleAfter
		switch capabilityState(report.String, capability[kind]) {
		case "available":
			g.status = "pending"
		case "requires_permission":
			g.status, g.reason = "failed", "permission_required"
		default:
			g.status, g.reason = "failed", "unsupported"
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// capabilityState `report?.capabilities?.[name]?.state`: shakli boshqa bo‘lsa bo‘sh (unsupported).
func capabilityState(report, name string) string {
	var top, caps, entry map[string]json.RawMessage
	var state string
	if json.Unmarshal([]byte(report), &top) != nil || json.Unmarshal(top["capabilities"], &caps) != nil ||
		json.Unmarshal(caps[name], &entry) != nil || json.Unmarshal(entry["state"], &state) != nil {
		return ""
	}
	return state
}

// applyOverlay Nest `applyOverlay`: istalgan overlay holati faqat yangiroq seq bilan yoziladi (heartbeat lease shu qiymatni
// qaytaradi). Parallel lock/unlock tartibsiz commit bo‘lsa ham eski buyruq yangisini bosib ketmaydi.
func applyOverlay(ctx context.Context, tx *sql.Tx, lessonID string, deviceIDs []string, locked bool, seq int64) error {
	if len(deviceIDs) == 0 {
		return nil
	}
	_, err := tx.ExecContext(ctx, `UPDATE lesson_devices SET overlay_locked = $3, overlay_seq = $4
		WHERE lesson_id = $1 AND device_id = ANY($2::uuid[]) AND (overlay_seq IS NULL OR overlay_seq < $4)`,
		lessonID, pq.Array(deviceIDs), locked, seq)
	return err
}

// Recent darsning oxirgi n buyrug‘i, eskisidan yangisiga (hodisalar snapshot’i: Nest `desc(seq).limit(50)` keyin `reverse`).
func Recent(ctx context.Context, db *sql.DB, lessonID string, n int) ([]*Command, error) {
	rows, err := db.QueryContext(ctx, `SELECT id FROM commands WHERE lesson_id = $1 ORDER BY seq DESC LIMIT $2`, lessonID, n)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]*Command, 0, len(ids))
	for _, id := range slices.Backward(ids) {
		c, err := view(ctx, db, id)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}
