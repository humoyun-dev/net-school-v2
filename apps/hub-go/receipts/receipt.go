// Package receipts qurilma buyruqlarini yetkazadi (long-poll va WSS) va qurilmadan kelgan tasdiqni saqlaydi
// (apps/api/src/modules/commands/device-commands.service.ts). Barcha buyruq turlari bir xil qoidada.
package receipts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

var ErrConflict = errors.New("Conflict")

// ConflictError v1 mijoziga qaytarish mumkin bo'lgan xabarni saqlaydi.
type ConflictError struct {
	message string
}

func (e *ConflictError) Error() string { return e.message }
func (e *ConflictError) Unwrap() error { return ErrConflict }

var errInvalidReceipt = errors.New("Request is invalid")

type Input struct {
	Status string
	Reason string
}

func (in Input) valid() bool {
	switch in.Status {
	case "acknowledged", "succeeded":
		return in.Reason == ""
	case "failed":
		return in.Reason == "unsupported" || in.Reason == "permission_required" || in.Reason == "error"
	}
	return false
}

// Parse v1 receiptRequestSchema bilan bir xil maydon nomlari va qiymatlarini tekshiradi.
func Parse(body []byte) (Input, error) {
	var fields map[string]json.RawMessage
	var in Input
	if json.Unmarshal(body, &fields) != nil || json.Unmarshal(fields["status"], &in.Status) != nil {
		return Input{}, errInvalidReceipt
	}
	if in.Status == "failed" {
		if len(fields) != 2 || json.Unmarshal(fields["reason"], &in.Reason) != nil {
			return Input{}, errInvalidReceipt
		}
	} else if len(fields) != 1 {
		return Input{}, errInvalidReceipt
	}
	if !in.valid() {
		return Input{}, errInvalidReceipt
	}
	return in, nil
}

// db-errors.ts dagi isUuid kabi chiziqchali katta va kichik o'n oltilik belgilarni qabul qiladi.
var receiptUUID = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Bir xil tasdiqda yozuv yo'q. Terminal holatni boshqa tasdiq bilan almashtirish mumkin emas.
func receiptChange(current, status string) (bool, error) {
	if current == status {
		return false, nil
	}
	switch current {
	case "pending", "sent", "acknowledged":
		return true, nil
	case "succeeded", "failed", "expired", "cancelled":
		return false, &ConflictError{"Target is already " + current}
	default:
		return false, errors.New("noma'lum command_targets holati")
	}
}

func Apply(ctx context.Context, db *sql.DB, device deviceauth.Device, commandID string, input Input, now time.Time) error {
	if !input.valid() {
		return errInvalidReceipt
	}
	if device.KeyFingerprint == "" || !receiptUUID.MatchString(commandID) || !receiptUUID.MatchString(device.ID) || !receiptUUID.MatchString(device.OrganizationID) || !receiptUUID.MatchString(device.SiteID) {
		return &ConflictError{"Unknown command target"}
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// Verify tasdiqlagan qurilma va kalit hali faol bo'lishi kerak.
	// Qurilma qatoridagi SHARE qulfi kalit, doira yoki retired_at o'zgarishini commit'gacha kutdiradi.
	var current, roomID, lessonID string
	err = tx.QueryRowContext(ctx, `
		SELECT t.status, l.room_id, l.id
		FROM command_targets t
		JOIN commands c ON c.id = t.command_id AND c.organization_id = t.organization_id
		JOIN lessons l ON l.id = c.lesson_id AND l.site_id = c.site_id AND l.organization_id = c.organization_id
		JOIN devices d ON d.id = t.device_id AND d.organization_id = t.organization_id AND d.site_id = c.site_id
		WHERE t.command_id = $1 AND t.device_id = $2 AND t.organization_id = $3
		  AND c.site_id = $4 AND d.retired_at IS NULL AND d.key_fingerprint = $5
		FOR SHARE OF d`,
		commandID, device.ID, device.OrganizationID, device.SiteID, device.KeyFingerprint).Scan(&current, &roomID, &lessonID)
	if errors.Is(err, sql.ErrNoRows) {
		return &ConflictError{"Unknown command target"}
	}
	if err != nil {
		return err
	}
	change, err := receiptChange(current, input.Status)
	if err != nil {
		return err
	}
	if !change {
		return tx.Commit()
	}

	// Nest singari faqat o'qilgan holatdan o'tamiz. Boshqa tasdiq, bekor qilish yoki expiry yutsa, yozmaymiz.
	now = now.Truncate(time.Millisecond)
	res, err := tx.ExecContext(ctx, `
		WITH changed AS (
			UPDATE command_targets
			SET status = $1, reason = NULLIF($2, ''), updated_at = $3,
			    acknowledged_at = CASE WHEN $1 = 'acknowledged' THEN $3 ELSE acknowledged_at END,
			    finished_at = CASE WHEN $1 IN ('succeeded','failed') THEN $3 ELSE finished_at END
			WHERE command_id = $4 AND device_id = $5 AND organization_id = $6 AND status = $7
			RETURNING command_id, device_id, status, reason, updated_at
		)
		INSERT INTO command_receipts (command_id, device_id, status, reason, received_at)
		SELECT command_id, device_id, status, reason, updated_at FROM changed`,
		input.Status, input.Reason, now, commandID, device.ID, device.OrganizationID, current)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return &ConflictError{"Target changed concurrently"}
	}

	if err = appendTargetUpdate(ctx, tx, device, roomID, lessonID, commandID, input.Status, now); err != nil {
		return err
	}
	return tx.Commit()
}
