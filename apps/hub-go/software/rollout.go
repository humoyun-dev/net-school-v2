package software

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/lib/pq"
)

const (
	createScope = "POST /software/actions"
	insertChunk = 1_000
	freshStatus = 90 * time.Second
)

// Companion hisobotidagi OS -> paket OS’i; Companion `architecture` (Node process.arch) -> paket manifestidagi arch.
var (
	packageOS   = map[string]string{"windows": "windows", "macos": "darwin", "linux": "linux"}
	packageArch = map[string]string{"x64": "amd64", "arm64": "arm64"}
)

// Input preview va yaratish so‘rovining zod chiqishi.
type Input struct {
	Type      string
	PackageID string
	Scope     power.Scope
	BatchSize int
	Confirm   *int
}

func (in Input) values() map[string]any {
	out := map[string]any{"type": in.Type, "packageId": in.PackageID, "scope": in.Scope.Request(), "batchSize": in.BatchSize}
	if in.Confirm != nil {
		out["confirmDeviceCount"] = *in.Confirm
	}
	return out
}

// parseInput qat’iy sxema; create — confirmDeviceCount majburiy.
func parseInput(b httpx.Body, create bool) (Input, bool) {
	var in Input
	keys := []string{"type", "packageId", "scope", "batchSize"}
	if create {
		keys = append(keys, "confirmDeviceCount")
	}
	if !b.Exactly(keys) {
		return in, false
	}
	var ok bool
	if in.Type, ok = b.Str("type"); !ok || in.Type != "install" && in.Type != "uninstall" && in.Type != "update" {
		return in, false
	}
	if in.PackageID, ok = b.Str("packageId"); !ok || !httpx.StrictUUID(in.PackageID) {
		return in, false
	}
	if in.Scope, ok = power.ParseScope(b["scope"]); !ok {
		return in, false
	}
	size, ok := httpx.Int(b["batchSize"])
	if !ok || size < 1 || size > 500 {
		return in, false
	}
	in.BatchSize = int(size)
	if create {
		n, ok := httpx.Int(b["confirmDeviceCount"])
		if !ok || n < 0 {
			return in, false
		}
		count := int(n)
		in.Confirm = &count
	}
	return in, true
}

func (s *Service) authorize(ctx context.Context, a *access.Actor, corr string, scope power.Scope) ([]string, error) {
	return power.Authorize(ctx, s.DB, a, corr, "software.deploy", scope, audit.Target{TargetType: "software_scope", TargetID: scope.Kind})
}

type pkg struct {
	id, format, name, version, sha256, os string
	arch                                  *string
}

// deployable o‘rnatish: noshirlar ro‘yxati. O‘zini yangilash: faqat bosh administrator, ro‘yxat o‘rniga reliz imzosi.
func (s *Service) deployable(ctx context.Context, a *access.Actor, corr string, in Input) (*pkg, error) {
	if in.Type == "update" {
		if err := s.publisher(ctx, a, corr, in.PackageID); err != nil {
			return nil, err
		}
	}
	var p pkg
	err := s.DB.QueryRowContext(ctx, `SELECT id, format, name, version, sha256, os, arch FROM software_packages
		WHERE id = $1 AND organization_id = $2 AND retired_at IS NULL`, in.PackageID, a.OrganizationID).
		Scan(&p.id, &p.format, &p.name, &p.version, &p.sha256, &p.os, &p.arch)
	if err == sql.ErrNoRows {
		return nil, &httpx.APIError{Code: "not_found", Message: "Package not found"}
	}
	if err != nil {
		return nil, err
	}
	if (in.Type == "update") != (p.format == "nsu") {
		return nil, &httpx.APIError{Code: "conflict", Message: "This package cannot be used for this action", Reason: "package_kind"}
	}
	if in.Type != "update" && p.format == "msi" && len(s.publishers()) == 0 {
		return nil, &httpx.APIError{Code: "conflict", Message: "No allowed publishers are configured", Reason: "publishers_not_configured"}
	}
	return &p, nil
}

type candidate struct {
	id, siteID, code string
	keyed, online    bool
}

// outdated hisobot bergan, lekin amalni bilmaydigan helper uni hech qachon olmaydi. Hisobot bermagan kompyuter kutiladi.
func outdated(status *string, kind string) bool {
	if status == nil {
		return false
	}
	parsed, ok := devices.ParseHelperStatus(json.RawMessage(*status))
	if !ok {
		return false
	}
	feature := "software"
	if kind == "update" {
		feature = "update"
	}
	features, _ := parsed.Get("features").([]any)
	return !slices.Contains(features, any(feature))
}

func (s *Service) candidates(ctx context.Context, organizationID string, in Input, p *pkg) ([]candidate, error) {
	found, err := power.Resolve(ctx, s.DB, organizationID, in.Scope)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(found))
	for i, d := range found {
		ids[i] = d.ID
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT c.report->>'os', c.report->>'architecture', d.id, d.site_id, coalesce(d.helper_public_key, '') <> '',
		d.helper_status_at, d.helper_status::text FROM devices d LEFT JOIN device_capabilities c ON c.device_id = d.id
		WHERE d.id = ANY($1::uuid[]) ORDER BY d.hostname, d.id`, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	now := s.now()
	var out []candidate
	for rows.Next() {
		var c candidate
		var os, arch, status *string
		var statusAt sql.NullTime
		if err := rows.Scan(&os, &arch, &c.id, &c.siteID, &c.keyed, &statusAt, &status); err != nil {
			return nil, err
		}
		c.online = statusAt.Valid && now.Sub(statusAt.Time) <= freshStatus
		deviceOS, deviceArch := "", ""
		if os != nil {
			deviceOS = packageOS[*os]
		}
		if arch != nil {
			deviceArch = packageArch[*arch]
		}
		switch {
		case !c.keyed:
			c.code = "no_helper"
		case deviceOS != "" && deviceOS != p.os:
			c.code = "os_mismatch"
		case p.arch != nil && deviceArch != "" && deviceArch != *p.arch:
			c.code = "arch_mismatch"
		case outdated(status, in.Type):
			c.code = "outdated"
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// Preview contracts `softwarePreviewSchema`.
type Preview struct {
	DeviceCount   int `json:"deviceCount"`
	EligibleCount int `json:"eligibleCount"`
	OSMismatch    int `json:"osMismatch"`
	ArchMismatch  int `json:"archMismatch"`
	NoHelper      int `json:"noHelper"`
	Outdated      int `json:"outdated"`
	Offline       int `json:"offline"`
}

// Preview POST /software/actions/preview.
func (s *Service) Preview(ctx context.Context, a *access.Actor, corr string, in Input) (*Preview, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	if _, err := s.authorize(ctx, a, corr, in.Scope); err != nil {
		return nil, err
	}
	p, err := s.deployable(ctx, a, corr, in)
	if err != nil {
		return nil, err
	}
	rows, err := s.candidates(ctx, a.OrganizationID, in, p)
	if err != nil {
		return nil, err
	}
	out := &Preview{DeviceCount: len(rows)}
	for _, c := range rows {
		switch c.code {
		case "":
			out.EligibleCount++
		case "os_mismatch":
			out.OSMismatch++
		case "arch_mismatch":
			out.ArchMismatch++
		case "no_helper":
			out.NoHelper++
		case "outdated":
			out.Outdated++
		}
		if c.keyed && !c.online {
			out.Offline++
		}
	}
	return out, nil
}

// Create POST /software/actions: 202, idempotent. Birinchi partiya hozir yoqiq kompyuterlardan (haqiqiy sinov).
func (s *Service) Create(ctx context.Context, a *access.Actor, corr, key string, in Input) (int, json.RawMessage, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	sites, err := s.authorize(ctx, a, corr, in.Scope)
	if err != nil {
		return 0, nil, err
	}
	request := in.values()
	stored, err := idempotency.Replay(ctx, s.DB, a.UserID, createScope, key, request)
	if err != nil {
		return 0, nil, err
	}
	if stored != nil {
		return stored.Status, stored.Body, nil
	}
	p, err := s.deployable(ctx, a, corr, in)
	if err != nil {
		return 0, nil, err
	}
	rows, err := s.candidates(ctx, a.OrganizationID, in, p)
	if err != nil {
		return 0, nil, err
	}
	if len(rows) == 0 {
		return 0, nil, &httpx.APIError{Code: "conflict", Message: "No devices in scope"}
	}
	if err := power.RequireConfirmation(len(rows), in.Confirm); err != nil {
		return 0, nil, err
	}
	now := s.now()
	var keyed, unable []candidate
	for _, c := range rows {
		if c.code == "" {
			keyed = append(keyed, c)
		} else {
			unable = append(unable, c)
		}
	}
	if len(keyed) == 0 {
		return 0, nil, &httpx.APIError{Code: "conflict", Message: "No eligible devices in scope", Reason: "no_eligible_devices"}
	}
	slices.SortStableFunc(keyed, func(a, b candidate) int {
		if a.online == b.online {
			return 0
		}
		if a.online {
			return -1
		}
		return 1
	})

	return idempotency.Run(ctx, s.DB, a.UserID, createScope, key, request, http.StatusAccepted, func(tx *sql.Tx) (any, error) {
		scope, err := jsonord.Marshal(in.Scope.Request())
		if err != nil {
			return nil, err
		}
		siteIDs, err := jsonord.Marshal(sites)
		if err != nil {
			return nil, err
		}
		var id string
		if err := tx.QueryRowContext(ctx, `INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status,
			requested_by, created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, 'running', $7, $8, $8) RETURNING id`,
			a.OrganizationID, p.id, in.Type, string(scope), string(siteIDs), in.BatchSize, a.UserID, now).Scan(&id); err != nil {
			return nil, err
		}
		targets := append(slices.Clip(keyed), unable...)
		for start := 0; start < len(targets); start += insertChunk {
			chunk := targets[start:min(start+insertChunk, len(targets))]
			ids, siteList, batches, codes := make([]string, len(chunk)), make([]string, len(chunk)), make([]int64, len(chunk)), make([]string, len(chunk))
			for i, c := range chunk {
				batch := int64(-1) // navbatsiz (bajara olmaydi)
				if c.code == "" {
					batch = int64((start + i) / in.BatchSize)
				}
				ids[i], siteList[i], batches[i], codes[i] = c.id, c.siteID, batch, c.code
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status,
				code, released_at, finished_at, updated_at)
				SELECT $1, d, $2, s, NULLIF(b, -1), CASE WHEN c <> '' THEN 'failed' WHEN b = 0 THEN 'pending' ELSE 'queued' END, NULLIF(c, ''),
				CASE WHEN b = 0 THEN $7::timestamptz END, CASE WHEN c <> '' THEN $7::timestamptz END, $7::timestamptz
				FROM unnest($3::uuid[], $4::uuid[], $5::bigint[], $6::text[]) AS x(d, s, b, c)`,
				id, a.OrganizationID, pq.Array(ids), pq.Array(siteList), pq.Array(batches), pq.Array(codes), now); err != nil {
				return nil, err
			}
		}
		if err := s.ok(ctx, tx, a, corr, "software.request", actionRow{id: id, organizationID: a.OrganizationID, sites: sites}, a.Stamp(map[string]any{
			"type": in.Type, "package": p.name + " " + p.version, "sha256": p.sha256, "scope": in.Scope.Summary(), "deviceCount": len(rows),
			"unable": len(unable), "batchSize": in.BatchSize})); err != nil {
			return nil, err
		}
		return View(ctx, tx, id, false)
	})
}

type actionRow struct {
	id, organizationID, kind, status, scopeKind string
	sites                                       []string
}

func (s *Service) ok(ctx context.Context, tx *sql.Tx, a *access.Actor, corr, name string, row actionRow, details map[string]any) error {
	e := audit.Entry{OrganizationID: &row.organizationID, ActorUserID: &a.UserID, Action: name, TargetType: "software_action", TargetID: row.id,
		Result: "succeeded", Details: details}
	if len(row.sites) == 1 {
		e.SiteID = &row.sites[0]
	}
	return audit.Write(ctx, tx, e, corr)
}

// Summary har holat soni.
type Summary struct {
	Queued    int `json:"queued"`
	Pending   int `json:"pending"`
	Done      int `json:"done"`
	Failed    int `json:"failed"`
	Expired   int `json:"expired"`
	Cancelled int `json:"cancelled"`
}

func (s *Summary) add(status string, n int) {
	switch status {
	case "queued":
		s.Queued += n
	case "pending":
		s.Pending += n
	case "done":
		s.Done += n
	case "failed":
		s.Failed += n
	case "expired":
		s.Expired += n
	case "cancelled":
		s.Cancelled += n
	}
}

// Target amalning bitta qurilmasi.
type Target struct {
	DeviceID       string      `json:"deviceId"`
	Hostname       string      `json:"hostname"`
	SiteID         string      `json:"siteId"`
	Status         string      `json:"status"`
	Code           *string     `json:"code"`
	RebootRequired bool        `json:"rebootRequired"`
	FinishedAt     *httpx.Time `json:"finishedAt"`
}

// Action contracts `softwareActionSchema`; Targets faqat GET /software/actions/:id da.
type Action struct {
	ID             string     `json:"id"`
	Type           string     `json:"type"`
	Status         string     `json:"status"`
	PackageName    string     `json:"packageName"`
	PackageOS      string     `json:"packageOs"`
	PackageArch    *string    `json:"packageArch"`
	PackageVersion string     `json:"packageVersion"`
	BatchSize      int        `json:"batchSize"`
	CreatedAt      httpx.Time `json:"createdAt"`
	Summary        Summary    `json:"summary"`
	Targets        *[]Target  `json:"targets,omitempty"`
}

const viewColumns = `a.id, a.type, a.status, p.name, p.os, p.arch, p.version, a.batch_size, a.created_at`

func scanView(r interface{ Scan(...any) error }, extra ...any) (*Action, error) {
	var out Action
	var created time.Time
	if err := r.Scan(append([]any{&out.ID, &out.Type, &out.Status, &out.PackageName, &out.PackageOS, &out.PackageArch, &out.PackageVersion,
		&out.BatchSize, &created}, extra...)...); err != nil {
		return nil, err
	}
	out.CreatedAt = httpx.Time(created)
	return &out, nil
}

// counts ro‘yxatda targetlar yuklanmaydi (minglab qurilma), faqat holat sonlari.
func counts(ctx context.Context, q power.Queryer, actions []*Action) error {
	if len(actions) == 0 {
		return nil
	}
	byID := map[string]*Action{}
	ids := make([]string, len(actions))
	for i, a := range actions {
		ids[i], byID[a.ID] = a.ID, a
	}
	rows, err := q.QueryContext(ctx, `SELECT action_id, status, count(*) FROM software_action_targets WHERE action_id = ANY($1::uuid[])
		GROUP BY action_id, status`, pq.Array(ids))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, status string
		var n int
		if err := rows.Scan(&id, &status, &n); err != nil {
			return err
		}
		byID[id].Summary.add(status, n)
	}
	return rows.Err()
}

// View amalning ko‘rinishi (kampus executor’i ham o‘qiydi).
func View(ctx context.Context, q power.Queryer, id string, withTargets bool) (*Action, error) {
	out, err := scanView(q.QueryRowContext(ctx, `SELECT `+viewColumns+` FROM software_actions a
		JOIN software_packages p ON p.id = a.package_id WHERE a.id = $1`, id))
	if err != nil {
		return nil, err
	}
	if err := counts(ctx, q, []*Action{out}); err != nil {
		return nil, err
	}
	if !withTargets {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT t.device_id, d.hostname, t.site_id, t.status, t.code, t.reboot_required, t.finished_at
		FROM software_action_targets t JOIN devices d ON d.id = t.device_id WHERE t.action_id = $1 ORDER BY d.hostname, t.device_id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	targets := []Target{}
	for rows.Next() {
		var t Target
		var finished sql.NullTime
		if err := rows.Scan(&t.DeviceID, &t.Hostname, &t.SiteID, &t.Status, &t.Code, &t.RebootRequired, &finished); err != nil {
			return nil, err
		}
		if finished.Valid {
			at := httpx.Time(finished.Time)
			t.FinishedAt = &at
		}
		targets = append(targets, t)
	}
	out.Targets = &targets
	return out, rows.Err()
}

// ListActions GET /software/actions: oxirgi 100 ta ko‘ra oladigan amal.
func (s *Service) ListActions(ctx context.Context, a *access.Actor, corr string) ([]*Action, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	visible, all := power.VisibleSites(*a)
	if !all && len(visible) == 0 {
		return nil, access.Deny(ctx, s.DB, a, corr, "software.deploy", audit.Target{TargetType: "software_action", TargetID: "list"}, nil)
	}
	query, args := `SELECT `+viewColumns+`, a.scope->>'kind', a.site_ids::text FROM software_actions a
		JOIN software_packages p ON p.id = a.package_id WHERE a.organization_id = $1`, []any{a.OrganizationID}
	if !all {
		allowed, err := jsonord.Marshal(visible)
		if err != nil {
			return nil, err
		}
		query, args = query+` AND a.scope->>'kind' <> 'organization' AND a.site_ids <@ $2::jsonb`, append(args, string(allowed))
	}
	rows, err := s.DB.QueryContext(ctx, query+` ORDER BY a.created_at DESC, a.id DESC LIMIT 100`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Action{}
	for rows.Next() {
		var kind, text string
		v, err := scanView(rows, &kind, &text)
		if err != nil {
			return nil, err
		}
		var sites []string
		if err := json.Unmarshal([]byte(text), &sites); err != nil {
			return nil, err
		}
		if power.CanManage(*a, a.OrganizationID, kind, sites, "software.deploy") {
			out = append(out, v)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, counts(ctx, s.DB, out)
}

// manageable topilmasa yoki ruxsat yo‘q bo‘lsa audit qilingan 403.
func (s *Service) manageable(ctx context.Context, a *access.Actor, corr, id string) (*actionRow, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	row := actionRow{organizationID: a.OrganizationID}
	var sites string
	err := sql.ErrNoRows
	if httpx.IsUUID(id) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, type, status, scope->>'kind', site_ids::text FROM software_actions
			WHERE id = $1 AND organization_id = $2`, id, a.OrganizationID).Scan(&row.id, &row.kind, &row.status, &row.scopeKind, &sites)
	}
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	if err == nil {
		if err := json.Unmarshal([]byte(sites), &row.sites); err != nil {
			return nil, err
		}
	}
	if err == sql.ErrNoRows || !power.CanManage(*a, a.OrganizationID, row.scopeKind, row.sites, "software.deploy") {
		return nil, access.Deny(ctx, s.DB, a, corr, "software.deploy", audit.Target{TargetType: "software_action", TargetID: id}, nil)
	}
	return &row, nil
}

// changeable NetSchool yangilanishini davom ettirish va bekor qilish ham faqat bosh administratorda.
func (s *Service) changeable(ctx context.Context, a *access.Actor, corr, id string) (*actionRow, error) {
	row, err := s.manageable(ctx, a, corr, id)
	if err != nil || row.kind != "update" {
		return row, err
	}
	return row, access.Require(ctx, s.DB, a, corr, "software.publish", access.Target{OrganizationID: a.OrganizationID},
		audit.Target{TargetType: "software_action", TargetID: row.id})
}

// Get GET /software/actions/:id.
func (s *Service) Get(ctx context.Context, a *access.Actor, corr, id string) (*Action, error) {
	row, err := s.manageable(ctx, a, corr, id)
	if err != nil {
		return nil, err
	}
	return View(ctx, s.DB, row.id, true)
}

// change resume/cancel: qator qulfi ostida holat tekshiriladi va o‘zgartiriladi.
func (s *Service) change(ctx context.Context, a *access.Actor, corr, id, name string, apply func(*sql.Tx, locked, time.Time) error) (*Action, error) {
	row, err := s.changeable(ctx, a, corr, id)
	if err != nil {
		return nil, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	current, err := lock(ctx, tx, row.id)
	if err != nil {
		return nil, err
	}
	if err := apply(tx, current, s.now()); err != nil {
		return nil, err
	}
	if err := s.ok(ctx, tx, a, corr, name, *row, nil); err != nil {
		return nil, err
	}
	out, err := View(ctx, tx, row.id, false)
	if err != nil {
		return nil, err
	}
	return out, tx.Commit()
}

// Resume POST /software/actions/:id/resume.
func (s *Service) Resume(ctx context.Context, a *access.Actor, corr, id string) (*Action, error) {
	return s.change(ctx, a, corr, id, "software.resume", func(tx *sql.Tx, current locked, at time.Time) error {
		if current.status != "paused" {
			return &httpx.APIError{Code: "conflict", Message: "Action is not paused", Reason: "action_not_paused"}
		}
		return release(ctx, tx, current.id, at)
	})
}

// Cancel POST /software/actions/:id/cancel.
func (s *Service) Cancel(ctx context.Context, a *access.Actor, corr, id string) (*Action, error) {
	return s.change(ctx, a, corr, id, "software.cancel", func(tx *sql.Tx, current locked, at time.Time) error {
		if current.status != "running" && current.status != "paused" {
			return &httpx.APIError{Code: "conflict", Message: "Action is already finished", Reason: "action_finished"}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE software_action_targets SET status = 'cancelled', finished_at = $2, updated_at = $2
			WHERE action_id = $1 AND status IN ('queued', 'pending')`, current.id, at); err != nil {
			return err
		}
		return setStatus(ctx, tx, current.id, "cancelled", at)
	})
}
