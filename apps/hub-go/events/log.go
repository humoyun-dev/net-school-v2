// Package events voqealar jurnali va outbox yozuvchisi (apps/api/src/modules/events/event-log.ts).
package events

import (
	"context"
	"database/sql"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// roomEventsLock xona voqealari uchun advisory lock nomi maydoni (Nest ROOM_EVENTS_LOCK, receipts bilan bir xil).
const roomEventsLock = 7_310_001

// Event bitta xona voqeasi. Data kalitlari JSONB’da tartiblanadi, shuning uchun xarita yetarli.
type Event struct {
	OrganizationID, SiteID, RoomID string
	LessonID                       *string
	Type                           string
	Data                           map[string]any
}

// LockRooms bir nechta xonaga yozadigan tranzaksiya lock’larni oldindan, tartib bilan oladi (deadlock bo‘lmasligi uchun).
// Lock commit’gacha ushlanadi: bir xonada seq tartibi commit tartibiga teng, cursor voqeani o‘tkazib yubormaydi.
func LockRooms(ctx context.Context, tx *sql.Tx, roomIDs ...string) error {
	sorted := slices.Compact(slices.Sorted(slices.Values(roomIDs)))
	for _, id := range sorted {
		if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1, hashtext($2::uuid::text))`, roomEventsLock, id); err != nil {
			return err
		}
	}
	return nil
}

// Append voqeani xona lock’i ostida yozadi.
func Append(ctx context.Context, tx *sql.Tx, e Event, at time.Time) error {
	if err := LockRooms(ctx, tx, e.RoomID); err != nil {
		return err
	}
	data, err := jsonord.Marshal(e.Data)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO events (organization_id, site_id, room_id, lesson_id, type, data, at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
		e.OrganizationID, e.SiteID, e.RoomID, e.LessonID, e.Type, string(data), at)
	return err
}

// Enqueue tashqi effektni (uyg‘otish, MeshCentral, media xonasini yopish) mutatsiya bilan bir tranzaksiyada navbatga qo‘yadi.
// Nest `Outbox.kick()` kerak emas: outbox triggeri commit bo‘lgach `ns_outbox` ishorasini beradi, Go ishchisi uni tinglaydi.
func Enqueue(ctx context.Context, tx *sql.Tx, organizationID, topic string, payload map[string]any, at time.Time) error {
	body, err := jsonord.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO outbox (organization_id, topic, payload, created_at, next_attempt_at) VALUES ($1, $2, $3::jsonb, $4, $4)`,
		organizationID, topic, string(body), at)
	return err
}
