package commands

import (
	"context"
	"database/sql"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

// DispatchLesson Dispatch uchun dars: id, tashkilot, bino va xona.
type DispatchLesson struct{ ID, OrganizationID, SiteID, RoomID string }

// Dispatch commands.service.ts `dispatch`: hub’ning o‘zi yaratadigan buyruq (`file.deliver`). Chaqiruvchi ruxsat va dars
// holatini tekshirgan, tranzaksiya uniki; audit ham chaqiruvchining ishi. Qodir bo‘lmagan qurilma `failed` bo‘ladi (Issue kabi
// offline/capability xatosi yo‘q). A’zolar FOR NO KEY UPDATE (device_id tartibida), Issue bilan bir xil: ko‘chirish (leaveLesson)
// shu yetkazish commit bo‘lguncha kutadi va uning yangi nishonlarini ham bekor qiladi.
func (s *Service) Dispatch(ctx context.Context, tx *sql.Tx, l DispatchLesson, kind string, payload map[string]any, issuedBy string, ttl time.Duration) error {
	now := s.now()
	ids, err := members(ctx, tx, l.ID, true)
	if err != nil {
		return err
	}
	gates, err := gate(ctx, tx, kind, ids, now)
	if err != nil {
		return err
	}
	body, err := jsonord.Marshal(payload)
	if err != nil {
		return err
	}
	var id string
	if err := tx.QueryRowContext(ctx, `INSERT INTO commands (organization_id, site_id, lesson_id, issued_by, type, payload, issued_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING id`,
		l.OrganizationID, l.SiteID, l.ID, issuedBy, kind, string(body), now, now.Add(ttl)).Scan(&id); err != nil {
		return err
	}
	if len(gates) == 0 {
		return nil
	}
	devices, statuses, reasons := make([]string, len(gates)), make([]string, len(gates)), make([]string, len(gates))
	pending := []string{}
	for i, g := range gates {
		devices[i], statuses[i], reasons[i] = g.deviceID, g.status, g.reason
		if g.status == "pending" {
			pending = append(pending, g.deviceID)
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO command_targets (command_id, device_id, organization_id, status, reason, updated_at, finished_at)
		SELECT $1, d, $2, st, NULLIF(r, ''), $3, CASE WHEN st = 'failed' THEN $3::timestamptz END
		FROM unnest($4::uuid[], $5::text[], $6::text[]) AS x(d, st, r)`,
		id, l.OrganizationID, now, pq.Array(devices), pq.Array(statuses), pq.Array(reasons)); err != nil {
		return err
	}
	slices.Sort(pending)
	lesson := l.ID
	if err := events.Append(ctx, tx, events.Event{OrganizationID: l.OrganizationID, SiteID: l.SiteID, RoomID: l.RoomID, LessonID: &lesson,
		Type: "command.created", Data: map[string]any{"commandId": id, "type": kind, "targets": len(gates), "pending": len(pending)}}, now); err != nil {
		return err
	}
	if err := events.Enqueue(ctx, tx, l.OrganizationID, "notify.devices", map[string]any{"deviceIds": pending}, now); err != nil {
		return err
	}
	return events.Enqueue(ctx, tx, l.OrganizationID, "notify.rooms", map[string]any{"roomIds": []string{l.RoomID}}, now)
}
