package policy

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

const (
	maxSuspensionSeconds = 720 * 60
	insertChunk          = 1_000
	suspensionScope      = "POST /policies/app-block-suspensions"
)

// Suspension contracts `appBlockSuspensionSchema`; maydon tartibi Nest `viewOf` dagidek.
type Suspension struct {
	ID          string      `json:"id"`
	SiteID      string      `json:"siteId"`
	Scope       any         `json:"scope"`
	CreatedBy   string      `json:"createdBy"`
	CreatedAt   httpx.Time  `json:"createdAt"`
	EndsAt      httpx.Time  `json:"endsAt"`
	CancelledAt *httpx.Time `json:"cancelledAt"`
	DeviceCount int         `json:"deviceCount"`
}

// SuspensionInput `createAppBlockSuspensionSchema` natijasi: ko‘lam faqat xonalar yoki aniq qurilmalar.
type SuspensionInput struct {
	Kind    string // rooms | devices
	IDs     []string
	Minutes int
	Confirm *int
}

// ParseSuspension `createAppBlockSuspensionSchema` (qat’iy): scope (rooms 1–200 / devices 1–500 UUID), minutes 1–720, confirmDeviceCount ≥ 0.
func ParseSuspension(b httpx.Body) (SuspensionInput, bool) {
	var in SuspensionInput
	if !b.Within("scope", "minutes", "confirmDeviceCount") {
		return in, false
	}
	var scope httpx.Body
	if !object(b["scope"], &scope) {
		return in, false
	}
	kind, ok := scope.Str("kind")
	field, limit := "roomIds", 200
	switch kind {
	case "rooms":
	case "devices":
		field, limit = "deviceIds", 500
	default:
		return in, false
	}
	if !ok || !scope.Exactly([]string{"kind", field}) {
		return in, false
	}
	var items []json.RawMessage
	if raw := scope[field]; len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &items) != nil || len(items) < 1 || len(items) > limit {
		return in, false
	}
	for _, item := range items {
		var id string
		if len(item) == 0 || item[0] != '"' || json.Unmarshal(item, &id) != nil || !httpx.StrictUUID(id) {
			return in, false
		}
		in.IDs = append(in.IDs, id)
	}
	in.Kind = kind
	minutes, ok := httpx.Int(b["minutes"])
	if !ok || minutes < 1 || minutes > 720 {
		return in, false
	}
	in.Minutes = int(minutes)
	if raw, present := b["confirmDeviceCount"]; present {
		n, ok := httpx.Int(raw)
		if !ok || n < 0 {
			return in, false
		}
		count := int(n)
		in.Confirm = &count
	}
	return in, true
}

func (in SuspensionInput) field() string {
	if in.Kind == "rooms" {
		return "roomIds"
	}
	return "deviceIds"
}

// request idempotency hash’i uchun zod chiqishi: faqat kelgan maydonlar.
func (in SuspensionInput) request() map[string]any {
	out := map[string]any{"scope": map[string]any{"kind": in.Kind, in.field(): in.IDs}, "minutes": in.Minutes}
	if in.Confirm != nil {
		out["confirmDeviceCount"] = *in.Confirm
	}
	return out
}

// scopeSummary power-scope.ts `scopeSummary`: audit uchun ixcham ko‘lam (500 ta id audit hajmidan oshmasin).
func (in SuspensionInput) scopeSummary() map[string]any {
	return map[string]any{"kind": in.Kind, "count": len(in.IDs), "ids": in.IDs[:min(20, len(in.IDs))]}
}

// authorizeScope power-scope.ts `authorizeScope(…, 'policy.manage')` faqat rooms/devices ko‘lami uchun: ko‘lamning har site’iga ruxsat;
// noma’lum yoki begona id — ruxsatsizlik kabi audit qilingan 403. Ko‘lam site’larini qaytaradi.
// shortcut: organization/sites ko‘lami va power.manage/software.deploy Task 13 (quvvat) da shu funksiyani umumlashtiradi.
func (s *Service) authorizeScope(ctx context.Context, a *access.Actor, corr string, in SuspensionInput) ([]string, error) {
	on := audit.Target{TargetType: "app_block_suspension", TargetID: "create"}
	query, targetType := `SELECT id, site_id FROM rooms WHERE organization_id = $1 AND id = ANY($2::uuid[])`, "room"
	if in.Kind == "devices" {
		query, targetType = `SELECT id, site_id FROM devices WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND retired_at IS NULL`, "device"
	}
	rows, err := s.DB.QueryContext(ctx, query, a.OrganizationID, pq.Array(in.IDs))
	if err != nil {
		return nil, err
	}
	found := map[string]string{}
	for rows.Next() {
		var id, site string
		if err := rows.Scan(&id, &site); err != nil {
			rows.Close()
			return nil, err
		}
		found[id] = site
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range in.IDs {
		if _, ok := found[id]; !ok {
			return nil, access.Deny(ctx, s.DB, a, corr, "policy.manage", audit.Target{TargetType: targetType, TargetID: id}, nil)
		}
	}
	var sites []string
	for _, site := range found {
		if !slices.Contains(sites, site) {
			sites = append(sites, site)
		}
	}
	slices.Sort(sites)
	for _, site := range sites {
		if err := access.Require(ctx, s.DB, a, corr, "policy.manage", access.Target{OrganizationID: a.OrganizationID, SiteID: &site}, on); err != nil {
			return nil, err
		}
	}
	return sites, nil
}

type scopeDevice struct{ id, siteID string }

// resolveScope power-scope.ts `resolveScope`: joriy holat bo‘yicha qurilmalar (retired chiqariladi), id tartibida.
func (s *Service) resolveScope(ctx context.Context, organizationID string, in SuspensionInput) ([]scopeDevice, error) {
	column := "room_id"
	if in.Kind == "devices" {
		column = "id"
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, site_id FROM devices WHERE organization_id = $1 AND retired_at IS NULL AND `+column+` = ANY($2::uuid[]) ORDER BY id`,
		organizationID, pq.Array(in.IDs))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []scopeDevice
	for rows.Next() {
		var d scopeDevice
		if err := rows.Scan(&d.id, &d.siteID); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

const suspensionColumns = `id, organization_id, site_id, scope::text, created_by, created_at, ends_at, cancelled_at`

type suspensionRow struct {
	Suspension
	organizationID string
	endsAt         time.Time
}

func scanSuspension(row scanner) (*suspensionRow, error) {
	var r suspensionRow
	var scope string
	var created time.Time
	var cancelled sql.NullTime
	if err := row.Scan(&r.ID, &r.organizationID, &r.SiteID, &scope, &r.CreatedBy, &created, &r.endsAt, &cancelled); err != nil {
		return nil, err
	}
	parsed, err := jsonord.Parse([]byte(scope))
	if err != nil {
		return nil, err
	}
	r.Scope, r.CreatedAt, r.EndsAt = parsed, httpx.Time(created), httpx.Time(r.endsAt)
	if cancelled.Valid {
		t := httpx.Time(cancelled.Time)
		r.CancelledAt = &t
	}
	return &r, nil
}

// isoTime `Date.toISOString()` (audit details ichida).
func isoTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// CreateSuspension POST /policies/app-block-suspensions: dastur taqiqini vaqtincha olib turish (faqat `policy.manage`).
func (s *Service) CreateSuspension(ctx context.Context, a *access.Actor, corr, key string, in SuspensionInput) (int, json.RawMessage, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	sites, err := s.authorizeScope(ctx, a, corr, in)
	if err != nil {
		return 0, nil, err
	}
	// Istisno bitta site’ga tegishli (ruxsat, ro‘yxat va audit shu site bo‘yicha).
	if len(sites) != 1 {
		return 0, nil, &httpx.APIError{Code: "validation_failed", Message: "Scope must be within one site"}
	}
	site := sites[0]
	request := in.request()
	stored, err := idempotency.Replay(ctx, s.DB, a.UserID, suspensionScope, key, request)
	if err != nil || stored != nil {
		if stored != nil {
			return stored.Status, stored.Body, nil
		}
		return 0, nil, err
	}
	found, err := s.resolveScope(ctx, a.OrganizationID, in)
	if err != nil {
		return 0, nil, err
	}
	if len(found) == 0 {
		return 0, nil, &httpx.APIError{Code: "conflict", Message: "No devices in scope"}
	}
	if err := requireConfirmation(len(found), in.Confirm); err != nil {
		return 0, nil, err
	}
	now := s.now()
	scopeText, err := jsonord.Marshal(request["scope"])
	if err != nil {
		return 0, nil, err
	}
	return idempotency.Run(ctx, s.DB, a.UserID, suspensionScope, key, request, http.StatusCreated, func(tx *sql.Tx) (any, error) {
		row, err := scanSuspension(tx.QueryRowContext(ctx, `INSERT INTO app_block_suspensions (organization_id, site_id, scope, created_by, created_at, ends_at)
			VALUES ($1, $2, $3::jsonb, $4, $5, $6) RETURNING `+suspensionColumns,
			a.OrganizationID, site, string(scopeText), a.UserID, now, now.Add(time.Duration(in.Minutes)*time.Minute)))
		if err != nil {
			return nil, err
		}
		for i := 0; i < len(found); i += insertChunk {
			chunk := found[i:min(i+insertChunk, len(found))]
			ids, sitesOf := make([]string, len(chunk)), make([]string, len(chunk))
			for j, d := range chunk {
				ids[j], sitesOf[j] = d.id, d.siteID
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO app_block_suspension_devices (suspension_id, device_id, organization_id, site_id)
				SELECT $1, d, $2, s FROM unnest($3::uuid[], $4::uuid[]) AS x(d, s)`, row.ID, a.OrganizationID, pq.Array(ids), pq.Array(sitesOf)); err != nil {
				return nil, err
			}
		}
		org := a.OrganizationID
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, ActorUserID: &a.UserID, Action: "policy.app_block_suspended",
			TargetType: "app_block_suspension", TargetID: row.ID, Result: "succeeded",
			Details: map[string]any{"minutes": in.Minutes, "endsAt": isoTime(row.endsAt), "deviceCount": len(found), "scope": in.scopeSummary()}}, corr); err != nil {
			return nil, err
		}
		row.DeviceCount = len(found)
		return &row.Suspension, nil
	})
}

// ListSuspensions GET /policies/app-block-suspensions?siteId=: faol (bekor qilinmagan, tugamagan) istisnolar.
func (s *Service) ListSuspensions(ctx context.Context, a *access.Actor, corr string, siteID *string) ([]Suspension, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	if siteID == nil {
		return nil, httpx.Validation
	}
	if err := access.Require(ctx, s.DB, a, corr, "policy.manage", access.Target{OrganizationID: a.OrganizationID, SiteID: siteID},
		audit.Target{TargetType: "site", TargetID: *siteID}); err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT `+suspensionColumns+`, (SELECT count(*) FROM app_block_suspension_devices d WHERE d.suspension_id = s.id)
		FROM app_block_suspensions s WHERE organization_id = $1 AND site_id = $2 AND cancelled_at IS NULL AND ends_at > $3
		ORDER BY created_at DESC, id DESC`, a.OrganizationID, *siteID, s.now())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Suspension{}
	for rows.Next() {
		var count int
		row, err := scanSuspension(countScanner{rows, &count})
		if err != nil {
			return nil, err
		}
		row.DeviceCount = count
		out = append(out, row.Suspension)
	}
	return out, rows.Err()
}

// countScanner qo‘shimcha oxirgi ustunni (qurilmalar soni) alohida o‘qiydi.
type countScanner struct {
	rows  *sql.Rows
	count *int
}

func (c countScanner) Scan(dst ...any) error { return c.rows.Scan(append(dst, c.count)...) }

// CancelSuspension POST /policies/app-block-suspensions/:id/cancel.
func (s *Service) CancelSuspension(ctx context.Context, a *access.Actor, corr, id string) (*Suspension, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	on := audit.Target{TargetType: "app_block_suspension", TargetID: id}
	var org, site string
	err := sql.ErrNoRows
	if httpx.IsUUID(id) {
		err = s.DB.QueryRowContext(ctx, `SELECT organization_id, site_id FROM app_block_suspensions WHERE id = $1 AND organization_id = $2`, id, a.OrganizationID).Scan(&org, &site)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, "policy.manage", on, nil)
	}
	if err != nil {
		return nil, err
	}
	if err := access.Require(ctx, s.DB, a, corr, "policy.manage", access.Target{OrganizationID: org, SiteID: &site}, on); err != nil {
		return nil, err
	}
	at := s.now()
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Shartli update: parallel bekor qilish yoki tugash bilan ikki marta audit yozilmaydi.
	row, err := scanSuspension(tx.QueryRowContext(ctx, `UPDATE app_block_suspensions SET cancelled_at = $2, cancelled_by = $3
		WHERE id = $1 AND cancelled_at IS NULL AND ends_at > $2 RETURNING `+suspensionColumns, id, at, a.UserID))
	if err == sql.ErrNoRows {
		return nil, &httpx.APIError{Code: "conflict", Message: "Suspension already ended"}
	}
	if err != nil {
		return nil, err
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &row.organizationID, SiteID: &row.SiteID, ActorUserID: &a.UserID, Action: "policy.app_block_resumed",
		TargetType: "app_block_suspension", TargetID: row.ID, Result: "succeeded", Details: map[string]any{"endsAt": isoTime(row.endsAt)}}, corr); err != nil {
		return nil, err
	}
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM app_block_suspension_devices WHERE suspension_id = $1`, row.ID).Scan(&row.DeviceCount); err != nil {
		return nil, err
	}
	return &row.Suspension, tx.Commit()
}

// ExpireSuspensions suspension.service.ts `expireDue`: muddati tugagan (bekor qilinmagan) istisnolar uchun audit bir marta —
// shartli update egallaydi. Chaqiruvchi tranzaksiyasida (maintenance ishchisi).
func ExpireSuspensions(ctx context.Context, tx *sql.Tx, now time.Time, corr string) error {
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
			TargetType: "app_block_suspension", TargetID: r.id, Result: "succeeded", Details: map[string]any{"endsAt": isoTime(r.endsAt)}}, corr); err != nil {
			return err
		}
	}
	return nil
}

// Lease qurilma uchun faol istisno: bekor qilinmagan va muddati tugamagan; bir nechta bo‘lsa eng kech tugaydigani.
type Lease struct {
	ID     string
	EndsAt time.Time
}

// ActiveSuspension suspension.service.ts `suspensionsOf(db, [deviceId], now)`: eng kech tugaydigan faol istisno (tenglikda katta id) yoki nil.
func ActiveSuspension(ctx context.Context, q queryRower, deviceID string, now time.Time) (*Lease, error) {
	var out Lease
	err := q.QueryRowContext(ctx, `SELECT s.id, s.ends_at FROM app_block_suspension_devices d JOIN app_block_suspensions s ON s.id = d.suspension_id
		WHERE d.device_id = $1 AND s.cancelled_at IS NULL AND s.ends_at > $2 ORDER BY s.ends_at DESC, s.id DESC LIMIT 1`, deviceID, now).Scan(&out.ID, &out.EndsAt)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return &out, err
}

// remainingSeconds Qurilma lease’ni monoton taymer bilan sanaydi; soat orqaga ketsa ham 12 soatdan oshmaydi.
func remainingSeconds(endsAt, now time.Time) int {
	ms := endsAt.Sub(now).Milliseconds()
	return int(min(maxSuspensionSeconds, max(1, math.Ceil(float64(ms)/1000))))
}
