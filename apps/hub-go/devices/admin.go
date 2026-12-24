package devices

import (
	"context"
	"database/sql"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/helprequests"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

// Admin devices.service.ts dagi xonaga biriktirish va retire. Now nil bo‘lsa soat vaqti.
type Admin struct {
	DB  *sql.DB
	Now func() time.Time
}

func (s *Admin) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

func (s *Admin) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type deviceRow struct {
	id, organizationID, siteID string
	roomID                     *string
}

// manageable faol (retired emas) qurilma + device.manage; topilmasa ham bir xil 403.
func (s *Admin) manageable(ctx context.Context, a *access.Actor, corr, deviceID string) (*deviceRow, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	var d deviceRow
	err := sql.ErrNoRows
	if httpx.IsUUID(deviceID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id FROM devices
			WHERE id = $1 AND organization_id = $2 AND retired_at IS NULL`, deviceID, a.OrganizationID).Scan(&d.id, &d.organizationID, &d.siteID, &d.roomID)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, "device.manage", audit.Target{TargetType: "device", TargetID: deviceID}, nil)
	}
	if err != nil {
		return nil, err
	}
	target := access.Target{OrganizationID: d.organizationID, SiteID: &d.siteID}
	if d.roomID != nil {
		target.RoomID = *d.roomID
	}
	return &d, access.Require(ctx, s.DB, a, corr, "device.manage", target, audit.Target{TargetType: "device", TargetID: d.id})
}

func (s *Admin) ok(ctx context.Context, tx *sql.Tx, a *access.Actor, corr, action string, d *deviceRow, details map[string]any) error {
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &d.organizationID, SiteID: &d.siteID, ActorUserID: &a.UserID, Action: action,
		TargetType: "device", TargetID: d.id, Result: "succeeded", Details: details}, corr)
}

// AssignRoom PUT /devices/:deviceId/room. roomID nil — xonadan chiqarish. Agent holati so‘ralmaydi (`unknown`/`unbound`).
func (s *Admin) AssignRoom(ctx context.Context, a *access.Actor, corr, deviceID string, roomID *string) (*Device, error) {
	device, err := s.manageable(ctx, a, corr, deviceID)
	if err != nil {
		return nil, err
	}
	if roomID != nil {
		var id string
		err := s.DB.QueryRowContext(ctx, `SELECT id FROM rooms WHERE id = $1 AND site_id = $2`, *roomID, device.siteID).Scan(&id)
		if err == sql.ErrNoRows {
			return nil, access.Deny(ctx, s.DB, a, corr, "device.manage", audit.Target{TargetType: "room", TargetID: *roomID}, &device.siteID)
		}
		if err != nil {
			return nil, err
		}
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var x rawDevice
	var org string
	if err := tx.QueryRowContext(ctx, `UPDATE devices SET room_id = $2 WHERE id = $1
		RETURNING id, organization_id, site_id, room_id, hostname, enrolled_at, last_heartbeat_at, helper_status::text, helper_status_at`, device.id, roomID).
		Scan(&x.d.ID, &org, &x.d.SiteID, &x.d.RoomID, &x.d.Hostname, &x.enrolled, &x.heartbeat, &x.helper, &x.helperAt); err != nil {
		return nil, err
	}
	now := s.now()
	if !sameRoom(roomID, device.roomID) {
		if err := leaveLesson(ctx, tx, a, corr, device.id, now); err != nil {
			return nil, err
		}
	}
	updated := &deviceRow{id: x.d.ID, organizationID: org, siteID: x.d.SiteID, roomID: x.d.RoomID}
	if err := s.ok(ctx, tx, a, corr, "device.assign_room", updated, map[string]any{"roomId": roomID, "previousRoomId": device.roomID}); err != nil {
		return nil, err
	}
	var bound bool
	if err := tx.QueryRowContext(ctx, `SELECT (SELECT report::text FROM device_capabilities WHERE device_id = $1),
		EXISTS (SELECT 1 FROM mesh_bindings WHERE device_id = $1)`, x.d.ID).Scan(&x.report, &bound); err != nil {
		return nil, err
	}
	locked, err := lockedDevices(ctx, tx, []string{x.d.ID})
	if err != nil {
		return nil, err
	}
	agent := "unbound"
	if bound {
		agent = "unknown"
	}
	d, err := x.present(agent, locked[x.d.ID], now)
	if err != nil {
		return nil, err
	}
	return &d, tx.Commit()
}

func sameRoom(a, b *string) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

// Retire DELETE /devices/:deviceId: qurilma identity’si bekor qilinadi (imzolangan so‘rovlar rad), MeshAgent bog‘lanishi o‘chiriladi.
func (s *Admin) Retire(ctx context.Context, a *access.Actor, corr, deviceID string) error {
	device, err := s.manageable(ctx, a, corr, deviceID)
	if err != nil {
		return err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := s.now()
	if _, err := tx.ExecContext(ctx, `UPDATE devices SET retired_at = $2 WHERE id = $1`, device.id, now); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM mesh_bindings WHERE device_id = $1`, device.id); err != nil {
		return err
	}
	// Ochiq imtihon oynasi qolsa uni paneldan yopib bo‘lmaydi: qamrov chiqarilgan qurilmani o‘tkazib yuboradi.
	if _, err := tx.ExecContext(ctx, `UPDATE device_recordings SET disabled_at = $2 WHERE device_id = $1 AND disabled_at IS NULL`, device.id, now); err != nil {
		return err
	}
	if err := leaveLesson(ctx, tx, a, corr, device.id, now); err != nil {
		return err
	}
	if err := s.ok(ctx, tx, a, corr, "device.retire", device, nil); err != nil {
		return err
	}
	return tx.Commit()
}

// leaveLesson devices.service.ts `#leaveLesson`: xonadan chiqqan yoki retire qilingan qurilma eski xona darsida qolmaydi —
// a’zolik tugaydi, yordam so‘rovi va masofaviy sessiyalari yopiladi, ochiq nishonlar bekor qilinadi.
// Lock tartibi (Go dars tugashi kabi): devices qatori (chaqiruvchi) → lesson_devices → command_targets → yordam va sessiya
// qatorlari → xona lock’i. Nest nishonlarni xona lock’idan keyin bekor qiladi; long-poll (receipts.Take) esa nishon qatorlarini
// ushlab xona lock’ini kutadi, shuning uchun Nest tartibida sikl (40P01) mumkin edi. Yordam/sessiya yopish nishonlarga tegmaydi:
// javob, voqealar tartibi va baza oqibati Nest bilan bir xil. Buyruq berish (commands.Service.issue) lessons (SHARE) →
// lesson_devices (NO KEY UPDATE, device_id tartibida) → command_targets INSERT → xona lock’i: ko‘chirish oldin kelsa Issue a’zolik
// qatorida kutib, chiqqan qurilmani qayta tekshirishda tashlaydi; Issue oldin kelsa ko‘chirish a’zolik qatorida kutadi va uning
// yangi nishonlarini ham bekor qiladi.
func leaveLesson(ctx context.Context, tx *sql.Tx, a *access.Actor, corr, deviceID string, at time.Time) error {
	left, err := ids(tx.QueryContext(ctx, `UPDATE lesson_devices SET released_at = $2 WHERE device_id = $1 AND released_at IS NULL RETURNING lesson_id`, deviceID, at))
	if err != nil {
		return err
	}
	cancelled := make([][]string, len(left))
	for i, lessonID := range left {
		if cancelled[i], err = ids(tx.QueryContext(ctx, `UPDATE command_targets SET status = 'cancelled', updated_at = $3, finished_at = $3
			WHERE device_id = $1 AND command_id IN (SELECT id FROM commands WHERE lesson_id = $2)
			  AND status IN ('pending', 'sent', 'acknowledged') RETURNING command_id`, deviceID, lessonID, at)); err != nil {
			return err
		}
	}
	actor := a.UserID
	var cleared []helprequests.Cleared
	for _, lessonID := range left {
		c, err := helprequests.ClearOpenOfDevice(ctx, tx, lessonID, deviceID, "device_left", &actor, at)
		if err != nil {
			return err
		}
		cleared = append(cleared, c...)
	}
	// Xona voqealaridan oldin: qator lock’lari (yordam, sessiya) xona lock’idan oldin; yordam voqealari sessiyalardan keyin.
	if err := remotesessions.CloseByDevice(ctx, tx, deviceID, "device_left", at, &actor, corr); err != nil {
		return err
	}
	if err := helprequests.AnnounceCleared(ctx, tx, cleared, at); err != nil {
		return err
	}
	for i, lessonID := range left {
		var org, site, room string
		err := tx.QueryRowContext(ctx, `SELECT organization_id, site_id, room_id FROM lessons WHERE id = $1`, lessonID).Scan(&org, &site, &room)
		if err == sql.ErrNoRows {
			continue
		}
		if err != nil {
			return err
		}
		lesson := lessonID
		for _, id := range cancelled[i] {
			if err := events.Append(ctx, tx, events.Event{OrganizationID: org, SiteID: site, RoomID: room, LessonID: &lesson,
				Type: "command.target_updated", Data: map[string]any{"commandId": id, "deviceId": deviceID, "status": "cancelled"}}, at); err != nil {
				return err
			}
		}
		if err := events.Enqueue(ctx, tx, org, "notify.rooms", map[string]any{"roomIds": []string{room}}, at); err != nil {
			return err
		}
		if err := events.Enqueue(ctx, tx, org, "notify.devices", map[string]any{"deviceIds": []string{deviceID}}, at); err != nil {
			return err
		}
	}
	return nil
}

// ids bitta uuid ustunli `RETURNING` natijasi.
func ids(rows *sql.Rows, err error) ([]string, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}
