package workers

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
)

// Qiymatlar software/rollout.service.ts va campus-actions.service.ts bilan bir xil.
const (
	// fetchWait: helper amalni shuncha vaqtda olib ketmasa (oflayn) partiya uni kutmaydi.
	fetchWait = 15 * time.Minute
	// resultWait: olib ketib natija bermasa ham.
	resultWait = time.Hour
	// targetTTL: oflayn kompyuter shu muddatda olmasa `expired`.
	targetTTL = 24 * time.Hour
	// campusNoAnswer: yetkazilgan, lekin javobsiz qolgan kampus amali shuncha vaqtdan keyin `expired`.
	campusNoAnswer = 10 * time.Minute
)

// expireAccountTargets accounts.service.ts `expireDue`: olinmagan amallar muddati tugagach `expired`. Shartli update:
// natija kelgan nishonga tegilmaydi. Bitta tranzaksiya, bitta correlation id.
func (m *Maintenance) expireAccountTargets(ctx context.Context, now time.Time) (int, error) {
	var count int
	corr := correlation()
	err := m.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE account_action_targets t SET status = 'expired', finished_at = $1, updated_at = $1
			FROM account_actions a WHERE a.id = t.action_id AND t.status = 'pending' AND a.expires_at <= $1
			RETURNING t.action_id, t.device_id, t.organization_id, t.site_id, a.type`, now)
		if err != nil {
			return err
		}
		type target struct{ action, device, org, site, typ string }
		var expired []target
		for rows.Next() {
			var e target
			if err := rows.Scan(&e.action, &e.device, &e.org, &e.site, &e.typ); err != nil {
				rows.Close()
				return err
			}
			expired = append(expired, e)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		count = len(expired)
		for _, e := range expired {
			org, site := e.org, e.site
			if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, Action: "account.result", TargetType: "device",
				TargetID: e.device, Result: "failed", Details: map[string]any{"actionId": e.action, "type": e.typ, "status": "expired"}}, corr); err != nil {
				return err
			}
		}
		return nil
	})
	return count, err
}

// expireSuspensions suspension.service.ts `expireDue`: tugagan (bekor qilinmagan) istisnolar uchun audit bir marta:
// shartli update egallaydi.
func (m *Maintenance) expireSuspensions(ctx context.Context, now time.Time) error {
	corr := correlation()
	return m.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE app_block_suspensions SET expiry_audited_at = $1
			WHERE ends_at <= $1 AND cancelled_at IS NULL AND expiry_audited_at IS NULL RETURNING id, organization_id, site_id, ends_at`, now)
		if err != nil {
			return err
		}
		type row struct {
			id, org, site string
			endsAt        time.Time
		}
		var expired []row
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.id, &r.org, &r.site, &r.endsAt); err != nil {
				rows.Close()
				return err
			}
			expired = append(expired, r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, r := range expired {
			org, site := r.org, r.site
			if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, Action: "policy.app_block_expired",
				TargetType: "app_block_suspension", TargetID: r.id, Result: "succeeded", Details: map[string]any{"endsAt": iso(r.endsAt)}}, corr); err != nil {
				return err
			}
		}
		return nil
	})
}

// expireCampusActions campus-actions.service.ts `expireDue`: muddatida yetkazilmagan amal — expired; yetkazilgan, lekin
// javobsiz qolgan — expired/no_answer (endi qayta yuborilmaydi). Shartli update: har amalga audit bir marta.
func (m *Maintenance) expireCampusActions(ctx context.Context, now time.Time) error {
	corr := correlation()
	return m.tx(ctx, func(tx *sql.Tx) error {
		type expired struct {
			id, org, hub, kind string
			expiresAt          time.Time
			reason             string
		}
		var all []expired
		const returning = ` RETURNING id, organization_id, hub_id, kind, expires_at`
		steps := []struct {
			reason, query string
			args          []any
		}{
			{"not_delivered", `UPDATE campus_actions SET status = 'expired', result = '{"code":"not_delivered","summary":{}}'::jsonb, updated_at = $1
				WHERE status = 'pending' AND expires_at <= $1` + returning, []any{now}},
			{"no_answer", `UPDATE campus_actions SET status = 'expired', result = '{"code":"no_answer","summary":{}}'::jsonb, updated_at = $1
				WHERE status = 'delivered' AND result IS NULL AND expires_at <= $2` + returning, []any{now, now.Add(-campusNoAnswer)}},
		}
		for _, step := range steps {
			rows, err := tx.QueryContext(ctx, step.query, step.args...)
			if err != nil {
				return err
			}
			for rows.Next() {
				e := expired{reason: step.reason}
				if err := rows.Scan(&e.id, &e.org, &e.hub, &e.kind, &e.expiresAt); err != nil {
					rows.Close()
					return err
				}
				all = append(all, e)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
		}
		for _, e := range all {
			org := e.org
			if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, Action: "campus.action_expired", TargetType: "campus_action",
				TargetID: e.id, Result: "succeeded", Details: map[string]any{"hubId": e.hub, "kind": e.kind, "reason": e.reason, "expiresAt": iso(e.expiresAt)}}, corr); err != nil {
				return err
			}
		}
		return nil
	})
}

// advanceRollouts rollout.service.ts `advanceAll`: vaqtga bog‘liq o‘tishlar — muddati o‘tgan nishonlar va tinchlangan
// partiyalar. Bitta buzilgan amal fon tsiklining qolgan ishlarini (darslarni yopish) to‘xtatmaydi.
func (m *Maintenance) advanceRollouts(ctx context.Context, now time.Time) error {
	rows, err := m.DB.QueryContext(ctx, `SELECT id FROM software_actions WHERE status = 'running'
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
		if err := m.tx(ctx, func(tx *sql.Tx) error { return advanceAction(ctx, tx, id, now) }); err != nil {
			log.Printf("Software action %s was not advanced: %v", id, err)
		}
	}
	return nil
}

type softwareAction struct{ id, org, typ, status string }

func advanceAction(ctx context.Context, tx *sql.Tx, id string, at time.Time) error {
	a := softwareAction{id: id}
	if err := tx.QueryRowContext(ctx, `SELECT organization_id, type, status FROM software_actions WHERE id = $1 FOR UPDATE`, id).Scan(&a.org, &a.typ, &a.status); err != nil {
		if err == sql.ErrNoRows {
			return fmt.Errorf("software action missing")
		}
		return err
	}
	if a.typ == "update" {
		// Darsdagi kompyuter "javob bermadi" hisoblanmaydi: kutish vaqti dars tugagach boshlanadi.
		if _, err := tx.ExecContext(ctx, `UPDATE software_action_targets t SET released_at = $2
			WHERE t.action_id = $1 AND t.status = 'pending' AND t.fetched_at IS NULL
			AND EXISTS (SELECT 1 FROM lesson_devices ld WHERE ld.device_id = t.device_id AND ld.released_at IS NULL)`, a.id, at); err != nil {
			return err
		}
	}
	if err := expireTargets(ctx, tx, a, at); err != nil {
		return err
	}
	return advance(ctx, tx, a, at)
}

func expireTargets(ctx context.Context, tx *sql.Tx, a softwareAction, at time.Time) error {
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
func advance(ctx context.Context, tx *sql.Tx, a softwareAction, at time.Time) error {
	if a.status != "running" {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT batch, status, released_at, fetched_at FROM software_action_targets WHERE action_id = $1`, a.id)
	if err != nil {
		return err
	}
	type target struct {
		batch             sql.NullInt64
		status            string
		releasedAt, fetch sql.NullTime
	}
	var targets []target
	for rows.Next() {
		var t target
		if err := rows.Scan(&t.batch, &t.status, &t.releasedAt, &t.fetch); err != nil {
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
	waiting, queued, pending, done, failed := false, false, false, 0, 0
	for _, t := range batch {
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
	if waiting {
		return nil
	}
	for _, t := range targets {
		queued = queued || t.status == "queued"
		pending = pending || t.status == "pending"
	}
	if !queued {
		if !pending {
			return setSoftwareStatus(ctx, tx, a.id, "completed", at)
		}
		return nil
	}
	// Birinchi partiya hech narsani isbotlamasa ham to‘xtaydi.
	if failed > done || (current == 0 && done == 0) {
		if err := setSoftwareStatus(ctx, tx, a.id, "paused", at); err != nil {
			return err
		}
		org := a.org
		return audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, Action: "software.pause", TargetType: "software_action", TargetID: a.id,
			Result: "succeeded", Details: map[string]any{"batch": current, "done": done, "failed": failed}}, correlation())
	}
	return releaseNextBatch(ctx, tx, a.id, at)
}

func releaseNextBatch(ctx context.Context, tx *sql.Tx, id string, at time.Time) error {
	var next sql.NullInt64
	err := tx.QueryRowContext(ctx, `SELECT batch FROM software_action_targets WHERE action_id = $1 AND status = 'queued' ORDER BY batch ASC LIMIT 1`, id).Scan(&next)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if err == sql.ErrNoRows || !next.Valid {
		return setSoftwareStatus(ctx, tx, id, "completed", at)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE software_action_targets SET status = 'pending', released_at = $3, updated_at = $3
		WHERE action_id = $1 AND batch = $2 AND status = 'queued'`, id, next.Int64, at); err != nil {
		return err
	}
	return setSoftwareStatus(ctx, tx, id, "running", at)
}

func setSoftwareStatus(ctx context.Context, tx *sql.Tx, id, status string, at time.Time) error {
	_, err := tx.ExecContext(ctx, `UPDATE software_actions SET status = $2, updated_at = $3 WHERE id = $1`, id, status, at)
	return err
}
