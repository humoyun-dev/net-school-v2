package workers

import (
	"context"
	"database/sql"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/accounts"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
)

// campusNoAnswer: yetkazilgan, lekin javobsiz qolgan kampus amali shuncha vaqtdan keyin `expired` (campus-actions.service.ts).
const campusNoAnswer = 10 * time.Minute

// expireAccountTargets accounts paketida.
func (m *Maintenance) expireAccountTargets(ctx context.Context, now time.Time) (count int, err error) {
	corr := correlation()
	err = m.tx(ctx, func(tx *sql.Tx) (err error) {
		count, err = accounts.ExpireDue(ctx, tx, now, corr)
		return
	})
	return
}

// expireSuspensions suspension.service.ts `expireDue`: tugagan (bekor qilinmagan) istisnolar uchun audit bir marta (policy paketida).
func (m *Maintenance) expireSuspensions(ctx context.Context, now time.Time) error {
	corr := correlation()
	return m.tx(ctx, func(tx *sql.Tx) error { return policy.ExpireSuspensions(ctx, tx, now, corr) })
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

// advanceRollouts software paketida.
func (m *Maintenance) advanceRollouts(ctx context.Context, now time.Time) error {
	return software.AdvanceAll(ctx, m.DB, now)
}
