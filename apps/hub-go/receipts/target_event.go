package receipts

import (
	"context"
	"database/sql"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

// EventLog.append bilan bir xil xona lock'i seq ajratilishidan commit'gacha ushlanadi.
// Bir nechta xona bilan ishlaydigan chaqiruvchi avval ularning lock'larini tartib bilan oladi.
func appendTargetUpdate(ctx context.Context, tx *sql.Tx, device deviceauth.Device, roomID, lessonID, commandID, status string, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(7310001, hashtext($1))`, roomID); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO events (organization_id,site_id,room_id,lesson_id,type,data,at)
		VALUES ($1,$2,$3,$4,'command.target_updated',
		        jsonb_build_object('commandId',$5::uuid,'deviceId',$6::uuid,'status',$7::text),$8)`,
		device.OrganizationID, device.SiteID, roomID, lessonID, commandID, device.ID, status, now)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO outbox (organization_id,topic,payload,created_at,next_attempt_at)
		VALUES ($1,'notify.rooms',jsonb_build_object('roomIds',jsonb_build_array($2::uuid)),$3,$3)`,
		device.OrganizationID, roomID, now)
	return err
}
