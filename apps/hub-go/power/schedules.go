package power

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

const (
	scheduleScope = "POST /power-schedules"
	duePerTick    = 20
)

// Schedule contracts `powerScheduleSchema`.
type Schedule struct {
	ID        string      `json:"id"`
	Type      string      `json:"type"`
	Scope     any         `json:"scope"`
	Rule      Rule        `json:"rule"`
	Enabled   bool        `json:"enabled"`
	NextRunAt *httpx.Time `json:"nextRunAt"`
	CreatedBy string      `json:"createdBy"`
	CreatedAt httpx.Time  `json:"createdAt"`
}

type scheduleRow struct {
	Schedule
	organizationID, scopeText, scopeKind string
	sites                                []string
	next                                 sql.NullTime
}

const scheduleColumns = `id, organization_id, type, scope::text, scope->>'kind', site_ids, days_of_week, time_of_day, timezone, enabled,
	next_run_at, created_by, created_at`

type scanner interface{ Scan(dst ...any) error }

func scanSchedule(row scanner) (*scheduleRow, error) {
	var r scheduleRow
	var days pq.Int64Array
	var created time.Time
	if err := row.Scan(&r.ID, &r.organizationID, &r.Type, &r.scopeText, &r.scopeKind, pq.Array(&r.sites), &days, &r.Rule.TimeOfDay,
		&r.Rule.Timezone, &r.Enabled, &r.next, &r.CreatedBy, &created); err != nil {
		return nil, err
	}
	for _, d := range days {
		r.Rule.DaysOfWeek = append(r.Rule.DaysOfWeek, int(d))
	}
	var err error
	if r.Scope, err = scopeValue(r.scopeText); err != nil {
		return nil, err
	}
	r.NextRunAt, r.CreatedAt = timePtr(r.next), httpx.Time(created)
	return &r, nil
}

// CreateSchedule POST /power-schedules: 201, idempotent. Bo‘sh ko‘lam ruxsat (yangi bino keyin to‘ladi).
func (s *Service) CreateSchedule(ctx context.Context, a *access.Actor, corr, key string, in Request) (int, json.RawMessage, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	sites, err := s.authorize(ctx, a, corr, in.Scope)
	if err != nil {
		return 0, nil, err
	}
	request := in.values()
	stored, err := idempotency.Replay(ctx, s.DB, a.UserID, scheduleScope, key, request)
	if err != nil {
		return 0, nil, err
	}
	if stored != nil {
		return stored.Status, stored.Body, nil
	}
	now := s.now()
	return idempotency.Run(ctx, s.DB, a.UserID, scheduleScope, key, request, http.StatusCreated, func(tx *sql.Tx) (any, error) {
		found, err := s.confirmed(ctx, tx, a, in)
		if err != nil {
			return nil, err
		}
		next, err := NextOccurrence(*in.Rule, now)
		if err != nil {
			return nil, err
		}
		scope, err := jsonord.Marshal(in.Scope.Request())
		if err != nil {
			return nil, err
		}
		row, err := scanSchedule(tx.QueryRowContext(ctx, `INSERT INTO power_schedules (organization_id, type, scope, site_ids, days_of_week,
			time_of_day, timezone, enabled, next_run_at, created_by, created_at, updated_at)
			VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, true, $8, $9, $10, $10) RETURNING `+scheduleColumns,
			a.OrganizationID, in.Type, string(scope), pq.Array(sites), pq.Array(in.Rule.DaysOfWeek), in.Rule.TimeOfDay, in.Rule.Timezone,
			next, a.UserID, now))
		if err != nil {
			return nil, err
		}
		if err := audit.Write(ctx, tx, entry(row.organizationID, row.sites, &a.UserID, "power.schedule_create", "power_schedule", row.ID,
			map[string]any{"type": row.Type, "scope": in.Scope.Summary(), "rule": *in.Rule, "deviceCount": len(found)}), corr); err != nil {
			return nil, err
		}
		return &row.Schedule, nil
	})
}

// ListSchedules GET /power-schedules: ko‘ra oladiganlar, yangisi oldin.
func (s *Service) ListSchedules(ctx context.Context, a *access.Actor) ([]Schedule, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT `+scheduleColumns+` FROM power_schedules WHERE organization_id = $1 ORDER BY created_at DESC, id DESC`,
		a.OrganizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Schedule{}
	for rows.Next() {
		row, err := scanSchedule(rows)
		if err != nil {
			return nil, err
		}
		if CanManage(*a, row.organizationID, row.scopeKind, row.sites, "power.manage") {
			out = append(out, row.Schedule)
		}
	}
	return out, rows.Err()
}

// UpdateSchedule PATCH /power-schedules/:id. Qoida o‘zgarsa yoki qayta yoqilsa keyingi vaqt qayta hisoblanadi.
func (s *Service) UpdateSchedule(ctx context.Context, a *access.Actor, corr, id string, in update) (*Schedule, error) {
	if _, _, err := s.find(ctx, a, corr, "power_schedules", "power_schedule", id); err != nil {
		return nil, err
	}
	now := s.now()
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	current, err := scanSchedule(tx.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM power_schedules WHERE id = $1 FOR UPDATE`, id))
	if err != nil {
		return nil, err
	}
	rule, enabled := current.Rule, current.Enabled
	if in.Rule != nil {
		rule = *in.Rule
	}
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	next := current.next
	switch {
	case !enabled:
		next = sql.NullTime{}
	case in.Rule != nil || !current.Enabled:
		at, err := NextOccurrence(rule, now)
		if err != nil {
			return nil, err
		}
		next = sql.NullTime{Time: at, Valid: true}
	}
	row, err := scanSchedule(tx.QueryRowContext(ctx, `UPDATE power_schedules SET days_of_week = $2, time_of_day = $3, timezone = $4, enabled = $5,
		next_run_at = $6, updated_at = $7 WHERE id = $1 RETURNING `+scheduleColumns,
		current.ID, pq.Array(rule.DaysOfWeek), rule.TimeOfDay, rule.Timezone, enabled, next, now))
	if err != nil {
		return nil, err
	}
	details := map[string]any{}
	if in.Enabled != nil {
		details["enabled"] = *in.Enabled
	}
	if in.Rule != nil {
		details["rule"] = *in.Rule
	}
	if err := audit.Write(ctx, tx, entry(row.organizationID, row.sites, &a.UserID, "power.schedule_update", "power_schedule", row.ID, details), corr); err != nil {
		return nil, err
	}
	return &row.Schedule, tx.Commit()
}

// RemoveSchedule DELETE /power-schedules/:id: yaratilgan amallar qoladi (schedule_id → null).
func (s *Service) RemoveSchedule(ctx context.Context, a *access.Actor, corr, id string) error {
	sites, kind, err := s.find(ctx, a, corr, "power_schedules", "power_schedule", id)
	if err != nil {
		return err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM power_schedules WHERE id = $1`, id); err != nil {
		return err
	}
	if err := audit.Write(ctx, tx, entry(a.OrganizationID, sites, &a.UserID, "power.schedule_delete", "power_schedule", id,
		map[string]any{"type": kind}), corr); err != nil {
		return err
	}
	return tx.Commit()
}

// RunDueSchedules `runDue`: vaqti kelgan jadvallar — bitta vaqtga bitta amal (unique (schedule_id, run_at)). Kechikkan →
// `missed` (ertalab kechagi o‘chirish bajarilmaydi). Har jadval o‘z tranzaksiyasida: bittasining xatosi boshqalarini to‘smaydi.
func RunDueSchedules(ctx context.Context, db *sql.DB, now time.Time) error {
	rows, err := db.QueryContext(ctx, `SELECT id FROM power_schedules WHERE enabled AND next_run_at <= $1 ORDER BY next_run_at LIMIT $2`, now, duePerTick)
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
	for _, id := range ids {
		if err := runSchedule(ctx, db, id, now); err != nil {
			log.Printf("power schedule %s failed: %v", id, err)
		}
	}
	return nil
}

func runSchedule(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	row, err := scanSchedule(tx.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM power_schedules WHERE id = $1 AND enabled AND next_run_at <= $2
		FOR UPDATE SKIP LOCKED`, id, now))
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	next, err := NextOccurrence(row.Rule, now)
	if err != nil {
		// Keyingi vaqti hisoblanmaydigan jadval (qo‘lda buzilgan mintaqa): amal yaratilmaydi (NestJS kabi), ammo navbatdan
		// chiqadi — aks holda har tikda qaytib, duePerTick o‘rinlarini egallaydi va boshqa jadvallar ishlamay qoladi.
		log.Printf("power schedule %s stopped: %v", row.ID, err)
		if _, err := tx.ExecContext(ctx, `UPDATE power_schedules SET next_run_at = NULL, updated_at = $2 WHERE id = $1`, row.ID, now); err != nil {
			return err
		}
		return tx.Commit()
	}
	runAt := row.next.Time
	sites := row.sites
	// Ko‘lam ishga tushish paytidagi holatda olinadi.
	if row.scopeKind == "organization" {
		if sites, err = SiteIDs(ctx, tx, row.organizationID); err != nil {
			return err
		}
	}
	missed := now.Sub(runAt) > MissedGrace
	status, completed := "scheduled", sql.NullTime{}
	if missed {
		status, completed = "missed", sql.NullTime{Time: now, Valid: true}
	}
	var actionID string
	err = tx.QueryRowContext(ctx, `INSERT INTO power_actions (organization_id, type, scope, site_ids, status, run_at, schedule_id, created_at, completed_at)
		VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9) ON CONFLICT (schedule_id, run_at) DO NOTHING RETURNING id`,
		row.organizationID, row.Type, row.scopeText, pq.Array(sites), status, runAt, row.ID, now, completed).Scan(&actionID)
	switch {
	case err == sql.ErrNoRows:
	case err != nil:
		return err
	case missed:
		if err := audit.Write(ctx, tx, entry(row.organizationID, sites, nil, "power.missed", "power_action", actionID,
			map[string]any{"type": row.Type, "scheduleId": row.ID, "runAt": iso(runAt)}), "power-"+actionID); err != nil {
			return err
		}
	default:
		if err := Materialize(ctx, tx, actionID, now, nil); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE power_schedules SET next_run_at = $2, updated_at = $3 WHERE id = $1`, row.ID, next, now); err != nil {
		return err
	}
	return tx.Commit()
}
