// Package helprequests yordam so‘rovlari (apps/api/src/modules/help-requests). Hozircha faqat dars tugashi va qurilma chiqishidagi yopish.
package helprequests

import (
	"context"
	"database/sql"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/events"
)

// Cleared yopilgan qator: voqea va uyg‘otish uchun kerakli maydonlar.
type Cleared struct {
	ID, OrganizationID, SiteID, RoomID, LessonID, DeviceID, Reason string
}

// ClearOpen darsning ochiq so‘rovlarini id tartibida qulflab yopadi; voqea ham, uyg‘otish ham yo‘q (AnnounceCleared qiladi).
// Qator lock’lari xona lock’idan oldin olinadi (ADR 0008): chaqiruvchi avval boshqa qator lock’larini oladi, keyin AnnounceCleared.
func ClearOpen(ctx context.Context, tx *sql.Tx, lessonID, reason string, clearedBy *string, at time.Time) ([]Cleared, error) {
	return clearOpen(ctx, tx, lessonID, nil, reason, clearedBy, at)
}

// ClearOpenOfDevice `clearOpen(tx, { lessonId, deviceId }, 'device_left', …)`: qurilma darsdan chiqqanda faqat uning so‘rovlari.
func ClearOpenOfDevice(ctx context.Context, tx *sql.Tx, lessonID, deviceID, reason string, clearedBy *string, at time.Time) ([]Cleared, error) {
	return clearOpen(ctx, tx, lessonID, &deviceID, reason, clearedBy, at)
}

func clearOpen(ctx context.Context, tx *sql.Tx, lessonID string, deviceID *string, reason string, clearedBy *string, at time.Time) ([]Cleared, error) {
	return release(ctx, tx, `lesson_id = $1 AND ($2::uuid IS NULL OR device_id = $2) AND cleared_at IS NULL`, []any{lessonID, deviceID}, reason, clearedBy, at)
}

// release help-requests.service.ts `#release`: qatorlar id tartibida qulflanadi va yopiladi. READ COMMITTED: kutishdan keyin
// allaqachon yopilgan qator tushmaydi (where qulfdan keyin qayta tekshiriladi). where `$1..` parametrlarini args dan oladi.
func release(ctx context.Context, tx *sql.Tx, where string, args []any, reason string, clearedBy *string, at time.Time) ([]Cleared, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, organization_id, site_id, room_id, lesson_id, device_id FROM help_requests WHERE `+where+` ORDER BY id FOR UPDATE`, args...)
	if err != nil {
		return nil, err
	}
	var out []Cleared
	for rows.Next() {
		c := Cleared{Reason: reason}
		if err := rows.Scan(&c.ID, &c.OrganizationID, &c.SiteID, &c.RoomID, &c.LessonID, &c.DeviceID); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(out) == 0 {
		return nil, err
	}
	for _, c := range out {
		if _, err := tx.ExecContext(ctx, `UPDATE help_requests SET cleared_at = $2, clear_reason = $3, cleared_by = $4 WHERE id = $1`, c.ID, at, reason, clearedBy); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// AnnounceCleared xona lock’i ushlangandan keyin: har yopilgan so‘rov uchun bitta voqea va xonalarni uyg‘otish.
func AnnounceCleared(ctx context.Context, tx *sql.Tx, cleared []Cleared, at time.Time) error {
	if len(cleared) == 0 {
		return nil
	}
	var roomIDs []string
	for _, c := range cleared {
		roomIDs = append(roomIDs, c.RoomID)
	}
	if err := events.LockRooms(ctx, tx, roomIDs...); err != nil {
		return err
	}
	rooms := map[string][]string{}
	var orgs []string
	for _, c := range cleared {
		lesson := c.LessonID
		if err := events.Append(ctx, tx, events.Event{OrganizationID: c.OrganizationID, SiteID: c.SiteID, RoomID: c.RoomID, LessonID: &lesson,
			Type: "help_request.cleared", Data: map[string]any{"helpRequestId": c.ID, "deviceId": c.DeviceID, "reason": c.Reason}}, at); err != nil {
			return err
		}
		if _, ok := rooms[c.OrganizationID]; !ok {
			orgs = append(orgs, c.OrganizationID)
		}
		rooms[c.OrganizationID] = append(rooms[c.OrganizationID], c.RoomID)
	}
	for _, org := range orgs {
		ids := slices.Compact(slices.Sorted(slices.Values(rooms[org])))
		if err := events.Enqueue(ctx, tx, org, "notify.rooms", map[string]any{"roomIds": ids}, at); err != nil {
			return err
		}
	}
	return nil
}
