package software

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
)

// Qiymatlar rollout.service.ts bilan bir xil.
const (
	// fetchWait: helper amalni shuncha vaqtda olib ketmasa (oflayn) partiya uni kutmaydi.
	fetchWait = 15 * time.Minute
	// resultWait: olib ketib natija bermasa ham.
	resultWait = time.Hour
	// targetTTL: oflayn kompyuter shu muddatda olmasa `expired`.
	targetTTL = 24 * time.Hour
)

func correlation() string { return "maintenance-" + uuid.New() }

type locked struct{ id, organizationID, kind, status string }

func lock(ctx context.Context, tx *sql.Tx, id string) (locked, error) {
	a := locked{id: id}
	err := tx.QueryRowContext(ctx, `SELECT organization_id, type, status FROM software_actions WHERE id = $1 FOR UPDATE`, id).
		Scan(&a.organizationID, &a.kind, &a.status)
	if err == sql.ErrNoRows {
		return a, fmt.Errorf("software action missing")
	}
	return a, err
}

// AdvanceAll `advanceAll`: vaqtga bog‘liq o‘tishlar — muddati o‘tgan nishonlar va tinchlangan partiyalar (maintenance
// ishchisi). Har amal o‘z tranzaksiyasida: bitta buzilgan amal fon tsiklining qolgan ishlarini (darslarni yopish) to‘xtatmaydi.
func AdvanceAll(ctx context.Context, db *sql.DB, now time.Time) error {
	rows, err := db.QueryContext(ctx, `SELECT id FROM software_actions WHERE status = 'running'
		UNION SELECT DISTINCT action_id FROM software_action_targets WHERE status = 'pending' AND released_at <= $1`, now.Add(-targetTTL))
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	slices.Sort(ids)
	for _, id := range ids {
		if err := advanceOne(ctx, db, id, now); err != nil {
			log.Printf("Software action %s was not advanced: %v", id, err)
		}
	}
	return nil
}

func advanceOne(ctx context.Context, db *sql.DB, id string, at time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	a, err := lock(ctx, tx, id)
	if err != nil {
		return err
	}
	if a.kind == "update" {
		// Darsdagi yoki imtihon yozuvidagi kompyuter "javob bermadi" hisoblanmaydi: kutish vaqti u tugagach boshlanadi. Paketni
		// olib bo'lib band bo'lgani ham o'rnatmaydi (mijoz oldin qayta so'raydi), u ham boshidan kutiladi. Yaqinda olgani esa
		// allaqachon o'rnatayotgan bo'lishi mumkin: natijasi shu partiyada sanalsin.
		if _, err := tx.ExecContext(ctx, `UPDATE software_action_targets t SET released_at = $2, fetched_at = CASE WHEN t.fetched_at > $3 THEN t.fetched_at END
			WHERE t.action_id = $1 AND t.status = 'pending' AND `+devices.UpdateHeld, a.id, at, at.Add(-fetchWait)); err != nil {
			return err
		}
	}
	if err := expireTargets(ctx, tx, a, at); err != nil {
		return err
	}
	if err := advance(ctx, tx, a, at); err != nil {
		return err
	}
	return tx.Commit()
}

func expireTargets(ctx context.Context, tx *sql.Tx, a locked, at time.Time) error {
	rows, err := tx.QueryContext(ctx, `UPDATE software_action_targets SET status = 'expired', finished_at = $2, updated_at = $2
		WHERE action_id = $1 AND status = 'pending' AND released_at <= $3 RETURNING organization_id, site_id, device_id`, a.id, at, at.Add(-targetTTL))
	if err != nil {
		return err
	}
	type target struct{ org, site, device string }
	var expired []target
	for rows.Next() {
		var t target
		if err := rows.Scan(&t.org, &t.site, &t.device); err != nil {
			rows.Close()
			return err
		}
		expired = append(expired, t)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, t := range expired {
		org, site := t.org, t.site
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, Action: "software.result", TargetType: "device", TargetID: t.device,
			Result: "failed", Details: map[string]any{"actionId": a.id, "outcome": "expired"}}, correlation()); err != nil {
			return err
		}
	}
	return nil
}

// advance chaqiruvchi amal qatorini qulflagan: partiya ikki marta ochilmaydi.
func advance(ctx context.Context, tx *sql.Tx, a locked, at time.Time) error {
	if a.status != "running" {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT t.batch, t.status, t.released_at, t.fetched_at, t.status = 'pending' AND t.fetched_at IS NULL AND a.type = 'update' AND `+devices.ExamOn+`
		FROM software_action_targets t JOIN software_actions a ON a.id = t.action_id WHERE t.action_id = $1`, a.id)
	if err != nil {
		return err
	}
	type target struct {
		batch             sql.NullInt64
		status            string
		releasedAt, fetch sql.NullTime
		exam              bool
	}
	var targets []target
	for rows.Next() {
		var t target
		if err := rows.Scan(&t.batch, &t.status, &t.releasedAt, &t.fetch, &t.exam); err != nil {
			rows.Close()
			return err
		}
		targets = append(targets, t)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	var current int64
	for _, t := range targets {
		if t.releasedAt.Valid && t.batch.Valid {
			current = max(current, t.batch.Int64)
		}
	}
	var batch []target
	for _, t := range targets {
		if t.releasedAt.Valid && t.batch.Valid && t.batch.Int64 == current {
			batch = append(batch, t)
		}
	}
	waiting, held, queued, pending, done, failed := false, false, false, false, 0, 0
	for _, t := range batch {
		// Dars jadval bilan tugaydi, imtihon esa qo‘lda o‘chiriladi: unutilgan bitta kompyuter keyingi partiyalarni to‘smasin.
		if t.exam {
			held = true
			continue
		}
		since, limit := t.releasedAt.Time, fetchWait
		if t.fetch.Valid {
			since, limit = t.fetch.Time, resultWait
		}
		if t.status == "pending" && at.Sub(since) < limit {
			waiting = true
		}
		switch t.status {
		case "done":
			done++
		case "failed":
			failed++
		}
	}
	// Birinchi partiyada natija hali yo‘q, kutilayotgani faqat imtihondagilar: isbotsiz davom ham etmaydi, to‘xtamaydi ham.
	if waiting || (held && current == 0 && done+failed == 0) {
		return nil
	}
	for _, t := range targets {
		queued = queued || t.status == "queued"
		pending = pending || t.status == "pending"
	}
	if !queued {
		if !pending {
			return setStatus(ctx, tx, a.id, "completed", at)
		}
		return nil
	}
	// Birinchi partiya hech narsani isbotlamasa ham to‘xtaydi.
	if failed > done || (current == 0 && done == 0) {
		if err := setStatus(ctx, tx, a.id, "paused", at); err != nil {
			return err
		}
		org := a.organizationID
		return audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, Action: "software.pause", TargetType: "software_action", TargetID: a.id,
			Result: "succeeded", Details: map[string]any{"batch": current, "done": done, "failed": failed}}, correlation())
	}
	return release(ctx, tx, a.id, at)
}

// release navbatdagi partiya; navbat bo‘sh bo‘lsa amal tugadi.
func release(ctx context.Context, tx *sql.Tx, id string, at time.Time) error {
	var next sql.NullInt64
	err := tx.QueryRowContext(ctx, `SELECT batch FROM software_action_targets WHERE action_id = $1 AND status = 'queued' ORDER BY batch ASC LIMIT 1`, id).Scan(&next)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if err == sql.ErrNoRows || !next.Valid {
		return setStatus(ctx, tx, id, "completed", at)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE software_action_targets SET status = 'pending', released_at = $3, updated_at = $3
		WHERE action_id = $1 AND batch = $2 AND status = 'queued'`, id, next.Int64, at); err != nil {
		return err
	}
	return setStatus(ctx, tx, id, "running", at)
}

func setStatus(ctx context.Context, tx *sql.Tx, id, status string, at time.Time) error {
	_, err := tx.ExecContext(ctx, `UPDATE software_actions SET status = $2, updated_at = $3 WHERE id = $1`, id, status, at)
	return err
}
