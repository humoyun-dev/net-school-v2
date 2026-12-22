// Package accounts lokal admin hisoblari amallari (apps/api/src/modules/accounts, P2h): inventar, preview, demote/restore,
// helper natijasi va muddat tugashi. Buyruqni Windows helper bajaradi; hub faqat amalni saqlaydi va natijani yozadi.
package accounts

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/collate"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/lib/pq"
)

const (
	// ttl oflayn qurilma shu muddatda olmasa amal `expired` (dizayn §5.3).
	ttl         = 24 * time.Hour
	createScope = "POST /account-actions"
	insertChunk = 1_000
	freshStatus = 90 * time.Second
)

// Service Now nil bo‘lsa soat vaqti.
type Service struct {
	DB  *sql.DB
	Now func() time.Time
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

func (s *Service) authorize(ctx context.Context, a *access.Actor, corr string, scope power.Scope) ([]string, error) {
	return power.Authorize(ctx, s.DB, a, corr, "policy.manage", scope, audit.Target{TargetType: "account_scope", TargetID: scope.Kind})
}

type helperRow struct {
	id       string
	status   *string
	statusAt sql.NullTime
}

func (s *Service) helperRows(ctx context.Context, organizationID string, scope power.Scope) ([]helperRow, error) {
	found, err := power.Resolve(ctx, s.DB, organizationID, scope)
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, helper_status::text, helper_status_at FROM devices WHERE id = ANY($1::uuid[])
		ORDER BY hostname, id`, pq.Array(deviceIDs(found)))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []helperRow
	for rows.Next() {
		var r helperRow
		if err := rows.Scan(&r.id, &r.status, &r.statusAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func deviceIDs(found []power.Device) []string {
	ids := make([]string, len(found))
	for i, d := range found {
		ids[i] = d.ID
	}
	return ids
}

type admin struct {
	name             string
	enabled, builtin bool
}

// inventoryOf saqlangan helper holatidagi inventar; yo‘q yoki yaroqsiz — nil.
func inventoryOf(status *string) *jsonord.Obj {
	if status == nil {
		return nil
	}
	parsed, ok := devices.ParseHelperStatus(json.RawMessage(*status))
	if !ok {
		return nil
	}
	inventory, _ := parsed.Get("inventory").(*jsonord.Obj)
	return inventory
}

// localAdmins inventardagi lokal admin a’zolari.
func localAdmins(inventory *jsonord.Obj) []admin {
	out := []admin{}
	members, _ := inventory.Get("admins").([]any)
	for _, item := range members {
		m := item.(*jsonord.Obj)
		if m.Get("kind") == "local" {
			out = append(out, admin{name: m.Get("name").(string), enabled: m.Get("enabled").(bool), builtin: m.Get("builtin").(bool)})
		}
	}
	return out
}

// Count (nom, qurilmalar soni).
type Count struct {
	Name    string `json:"name"`
	Devices int    `json:"devices"`
}

// countByName har qurilmadagi nomlar → (nom, qurilmalar soni), registrsiz; ko‘p uchragani oldin, teng bo‘lsa localeCompare.
func countByName(perDevice [][]string) []Count {
	index := map[string]int{}
	out := []Count{}
	for _, names := range perDevice {
		for _, name := range names {
			key := strings.ToLower(name)
			i, ok := index[key]
			if !ok {
				i = len(out)
				index[key] = i
				out = append(out, Count{Name: name})
			}
			out[i].Devices++
		}
	}
	slices.SortStableFunc(out, func(a, b Count) int {
		if a.Devices != b.Devices {
			return b.Devices - a.Devices
		}
		return collate.Compare(a.Name, b.Name)
	})
	return out
}

// AdminOn inventardagi tanlov ro‘yxati elementi.
type AdminOn struct {
	Name           string `json:"name"`
	AdminOnDevices int    `json:"adminOnDevices"`
}

// Inventory contracts `accountInventorySchema`.
type Inventory struct {
	Accounts         []AdminOn `json:"accounts"`
	DevicesTotal     int       `json:"devicesTotal"`
	DevicesReporting int       `json:"devicesReporting"`
	Demoted          []Count   `json:"demoted"`
}

// Inventory GET /account-actions/inventory.
func (s *Service) Inventory(ctx context.Context, a *access.Actor, corr string, siteID *string) (*Inventory, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	scope := power.Scope{Kind: "organization"}
	if siteID != nil {
		scope = power.Scope{Kind: "sites", IDs: []string{*siteID}}
	}
	if _, err := s.authorize(ctx, a, corr, scope); err != nil {
		return nil, err
	}
	rows, err := s.helperRows(ctx, a.OrganizationID, scope)
	if err != nil {
		return nil, err
	}
	out := &Inventory{Accounts: []AdminOn{}, DevicesTotal: len(rows)}
	var names [][]string
	for _, r := range rows {
		inventory := inventoryOf(r.status)
		if inventory == nil {
			continue
		}
		out.DevicesReporting++
		// Ichki Administrator nishon bo‘la olmaydi, shu sabab tanlov ro‘yxatiga kirmaydi.
		var mine []string
		for _, m := range localAdmins(inventory) {
			if !m.builtin {
				mine = append(mine, m.name)
			}
		}
		names = append(names, mine)
	}
	for _, c := range countByName(names) {
		out.Accounts = append(out.Accounts, AdminOn{c.Name, c.Devices})
	}
	out.Demoted, err = s.demoted(ctx, a.OrganizationID, rows)
	return out, err
}

// demoted shu qurilmalarda haqiqatan o‘tkazilgan nomlar: target `failed` bo‘lsa ham hisob natijasi `done` bo‘lishi mumkin;
// `already_standard`ni NetSchool o‘tkazmagan. Helper jurnalidagi nomlar ham qo‘shiladi. Qurilmada nom bir marta sanaladi.
func (s *Service) demoted(ctx context.Context, organizationID string, rows []helperRow) ([]Count, error) {
	type set struct {
		index map[string]int
		names []string
	}
	add := func(s *set, name string) {
		key := strings.ToLower(name)
		if i, ok := s.index[key]; ok {
			s.names[i] = name
			return
		}
		s.index[key] = len(s.names)
		s.names = append(s.names, name)
	}
	perDevice := map[string]*set{}
	ids := make([]string, len(rows))
	for i, r := range rows {
		ids[i] = r.id
		mine := &set{index: map[string]int{}}
		if inventory := inventoryOf(r.status); inventory != nil {
			journaled, _ := inventory.Get("demoted").([]any)
			for _, name := range journaled {
				add(mine, name.(string))
			}
		}
		perDevice[r.id] = mine
	}
	targets, err := s.DB.QueryContext(ctx, `SELECT t.device_id, t.results::text FROM account_action_targets t
		JOIN account_actions a ON a.id = t.action_id
		WHERE t.organization_id = $1 AND a.type = 'demote' AND t.device_id = ANY($2::uuid[])`, organizationID, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer targets.Close()
	for targets.Next() {
		var device, text string
		if err := targets.Scan(&device, &text); err != nil {
			return nil, err
		}
		var results []Result
		if err := json.Unmarshal([]byte(text), &results); err != nil {
			return nil, err
		}
		for _, r := range results {
			if mine := perDevice[device]; mine != nil && r.Outcome == "done" && (r.Code == nil || *r.Code != "already_standard") {
				add(mine, r.Account)
			}
		}
	}
	if err := targets.Err(); err != nil {
		return nil, err
	}
	all := make([][]string, len(rows))
	for i, r := range rows {
		all[i] = perDevice[r.id].names
	}
	return countByName(all), nil
}

// Preview contracts `accountPreviewSchema`.
type Preview struct {
	DeviceCount     int     `json:"deviceCount"`
	AdminDevices    int     `json:"adminDevices"`
	NoOtherAdmin    int     `json:"noOtherAdmin"`
	Offline         int     `json:"offline"`
	NoInventory     int     `json:"noInventory"`
	RemainingAdmins []Count `json:"remainingAdmins"`
}

// Preview POST /account-actions/preview: faqat ma’lumot, qurilma bajarish paytida o‘zi tekshiradi.
func (s *Service) Preview(ctx context.Context, a *access.Actor, corr string, in Input) (*Preview, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	if _, err := s.authorize(ctx, a, corr, in.Scope); err != nil {
		return nil, err
	}
	rows, err := s.helperRows(ctx, a.OrganizationID, in.Scope)
	if err != nil {
		return nil, err
	}
	named := map[string]bool{}
	for _, n := range in.Accounts {
		named[strings.ToLower(n)] = true
	}
	isTarget := func(m admin) bool { return !m.builtin && named[strings.ToLower(m.name)] }
	now := s.now()
	out := &Preview{DeviceCount: len(rows)}
	var remaining [][]string
	for _, r := range rows {
		if !r.statusAt.Valid || now.Sub(r.statusAt.Time) > freshStatus {
			out.Offline++
		}
		inventory := inventoryOf(r.status)
		if inventory == nil {
			out.NoInventory++
			continue
		}
		admins := localAdmins(inventory)
		if !slices.ContainsFunc(admins, isTarget) {
			continue
		}
		out.AdminDevices++
		// Faqat o‘tkazish adminlarni kamaytiradi.
		if in.Type == "demote" {
			var others []string
			for _, m := range admins {
				if m.enabled && !isTarget(m) {
					others = append(others, m.name)
				}
			}
			if len(others) == 0 {
				out.NoOtherAdmin++
			}
			remaining = append(remaining, others)
		}
	}
	out.RemainingAdmins = countByName(remaining)
	return out, nil
}

// Summary har holat soni.
type Summary struct {
	Pending int `json:"pending"`
	Done    int `json:"done"`
	Failed  int `json:"failed"`
	Expired int `json:"expired"`
}

func (s *Summary) add(status string, n int) {
	switch status {
	case "pending":
		s.Pending += n
	case "done":
		s.Done += n
	case "failed":
		s.Failed += n
	case "expired":
		s.Expired += n
	}
}

// Target amalning bitta qurilmasi.
type Target struct {
	DeviceID   string      `json:"deviceId"`
	Hostname   string      `json:"hostname"`
	SiteID     string      `json:"siteId"`
	Status     string      `json:"status"`
	Reason     *string     `json:"reason"`
	Results    any         `json:"results"`
	FinishedAt *httpx.Time `json:"finishedAt"`
}

// Action contracts `accountActionSchema`; Targets faqat GET /account-actions/:id da.
type Action struct {
	ID        string     `json:"id"`
	Type      string     `json:"type"`
	Accounts  any        `json:"accounts"`
	CreatedAt httpx.Time `json:"createdAt"`
	ExpiresAt httpx.Time `json:"expiresAt"`
	Summary   Summary    `json:"summary"`
	Targets   *[]Target  `json:"targets,omitempty"`
}

type row struct {
	Action
	kind  string
	sites []string
}

const columns = `id, type, accounts::text, created_at, expires_at, scope->>'kind', site_ids::text`

func scanAction(r interface{ Scan(...any) error }) (*row, error) {
	var out row
	var accounts, sites string
	var created, expires time.Time
	if err := r.Scan(&out.ID, &out.Type, &accounts, &created, &expires, &out.kind, &sites); err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(sites), &out.sites); err != nil {
		return nil, err
	}
	var err error
	if out.Accounts, err = jsonord.Parse([]byte(accounts)); err != nil {
		return nil, err
	}
	out.CreatedAt, out.ExpiresAt = httpx.Time(created), httpx.Time(expires)
	return &out, nil
}

// summaries ro‘yxat va yaratish uchun: targetlar yuklanmaydi (minglab qurilma), faqat holat sonlari.
func summaries(ctx context.Context, q power.Queryer, actions []*Action) error {
	if len(actions) == 0 {
		return nil
	}
	byID := map[string]*Action{}
	ids := make([]string, len(actions))
	for i, a := range actions {
		ids[i], byID[a.ID] = a.ID, a
	}
	rows, err := q.QueryContext(ctx, `SELECT action_id, status, count(*) FROM account_action_targets WHERE action_id = ANY($1::uuid[])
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

// Create POST /account-actions: 202, idempotent. Unix yoki helper’siz qurilma targeti darhol `failed`.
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
	found, err := power.Resolve(ctx, s.DB, a.OrganizationID, in.Scope)
	if err != nil {
		return 0, nil, err
	}
	if len(found) == 0 {
		return 0, nil, &httpx.APIError{Code: "conflict", Message: "No devices in scope"}
	}
	if err := power.RequireConfirmation(len(found), in.Confirm); err != nil {
		return 0, nil, err
	}
	now := s.now()
	return idempotency.Run(ctx, s.DB, a.UserID, createScope, key, request, http.StatusAccepted, func(tx *sql.Tx) (any, error) {
		accounts, err := jsonord.Marshal(in.Accounts)
		if err != nil {
			return nil, err
		}
		scope, err := jsonord.Marshal(in.Scope.Request())
		if err != nil {
			return nil, err
		}
		siteIDs, err := jsonord.Marshal(sites)
		if err != nil {
			return nil, err
		}
		action, err := scanAction(tx.QueryRowContext(ctx, `INSERT INTO account_actions (organization_id, type, accounts, scope, site_ids, requested_by,
			created_at, expires_at) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7, $8) RETURNING `+columns,
			a.OrganizationID, in.Type, string(accounts), string(scope), string(siteIDs), a.UserID, now, now.Add(ttl)))
		if err != nil {
			return nil, err
		}
		failure, err := unsupported(ctx, tx, deviceIDs(found))
		if err != nil {
			return nil, err
		}
		for chunk := range slices.Chunk(found, insertChunk) {
			ids, siteList, reasons := make([]string, len(chunk)), make([]string, len(chunk)), make([]string, len(chunk))
			for i, d := range chunk {
				ids[i], siteList[i], reasons[i] = d.ID, d.SiteID, failure[d.ID]
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO account_action_targets (action_id, device_id, organization_id, site_id, status, reason, finished_at, updated_at)
				SELECT $1, d, $2, s, CASE WHEN r = '' THEN 'pending' ELSE 'failed' END, NULLIF(r, ''), CASE WHEN r = '' THEN NULL ELSE $6::timestamptz END, $6::timestamptz
				FROM unnest($3::uuid[], $4::uuid[], $5::text[]) AS x(d, s, r)`,
				action.ID, a.OrganizationID, pq.Array(ids), pq.Array(siteList), pq.Array(reasons), now); err != nil {
				return nil, err
			}
		}
		noHelper, unsupportedOS := 0, 0
		for _, reason := range failure {
			if reason == "no_helper" {
				noHelper++
			} else {
				unsupportedOS++
			}
		}
		request := audit.Entry{OrganizationID: &a.OrganizationID, ActorUserID: &a.UserID, Action: "account.request", TargetType: "account_action",
			TargetID: action.ID, Result: "succeeded", Details: map[string]any{"type": in.Type, "accounts": in.Accounts, "scope": in.Scope.Summary(),
				"deviceCount": len(found), "noHelper": noHelper, "unsupportedOs": unsupportedOS}}
		if len(sites) == 1 {
			request.SiteID = &sites[0]
		}
		if err := audit.Write(ctx, tx, request, corr); err != nil {
			return nil, err
		}
		// Darhol yakunlangan targetlar ham qurilma natijasi: har biri auditda (dizayn §5.3).
		for _, d := range found {
			if reason := failure[d.ID]; reason != "" {
				if err := auditResult(ctx, tx, a.OrganizationID, d.SiteID, d.ID, "failed", corr,
					map[string]any{"actionId": action.ID, "type": in.Type, "status": "failed", "reason": reason}); err != nil {
					return nil, err
				}
			}
		}
		return &action.Action, summaries(ctx, tx, []*Action{&action.Action})
	})
}

// unsupported hisob amalini bajara olmaydigan qurilmalar: faqat Windows helper; hisobot yo‘q — noma’lum OS (mumkin).
func unsupported(ctx context.Context, tx *sql.Tx, ids []string) (map[string]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT d.id, d.helper_public_key IS NULL, c.report->>'os' FROM devices d
		LEFT JOIN device_capabilities c ON c.device_id = d.id WHERE d.id = ANY($1::uuid[])`, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id string
		var noKey bool
		var os *string
		if err := rows.Scan(&id, &noKey, &os); err != nil {
			return nil, err
		}
		switch {
		case noKey:
			out[id] = "no_helper"
		case os != nil && *os != "windows":
			out[id] = "unsupported_os"
		}
	}
	return out, rows.Err()
}

func auditResult(ctx context.Context, tx *sql.Tx, organizationID, siteID, deviceID, result, corr string, details map[string]any) error {
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &organizationID, SiteID: &siteID, Action: "account.result", TargetType: "device",
		TargetID: deviceID, Result: result, Details: details}, corr)
}

// List GET /account-actions.
func (s *Service) List(ctx context.Context, a *access.Actor, corr string, limit int) ([]*Action, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	visible, all := power.VisibleSites(*a)
	if !all && len(visible) == 0 {
		return nil, access.Deny(ctx, s.DB, a, corr, "policy.manage", audit.Target{TargetType: "account_action", TargetID: "list"}, nil)
	}
	query, args := `SELECT `+columns+` FROM account_actions WHERE organization_id = $1`, []any{a.OrganizationID, limit}
	if !all {
		allowed, err := jsonord.Marshal(visible)
		if err != nil {
			return nil, err
		}
		query, args = query+` AND scope->>'kind' <> 'organization' AND site_ids <@ $3::jsonb`, append(args, string(allowed))
	}
	rows, err := s.DB.QueryContext(ctx, query+` ORDER BY created_at DESC, id DESC LIMIT $2`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Action{}
	for rows.Next() {
		r, err := scanAction(rows)
		if err != nil {
			return nil, err
		}
		// SQL filtri bilan bir xil qoida — ikkinchi himoya.
		if power.CanManage(*a, a.OrganizationID, r.kind, r.sites, "policy.manage") {
			out = append(out, &r.Action)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, summaries(ctx, s.DB, out)
}

// Get GET /account-actions/:id (targetlar bilan); summary shu qatorlardan.
func (s *Service) Get(ctx context.Context, a *access.Actor, corr, id string) (*Action, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	var found *row
	if httpx.IsUUID(id) {
		var err error
		found, err = scanAction(s.DB.QueryRowContext(ctx, `SELECT `+columns+` FROM account_actions WHERE id = $1 AND organization_id = $2`, id, a.OrganizationID))
		if err != nil && err != sql.ErrNoRows {
			return nil, err
		}
	}
	if found == nil || !power.CanManage(*a, a.OrganizationID, found.kind, found.sites, "policy.manage") {
		return nil, access.Deny(ctx, s.DB, a, corr, "policy.manage", audit.Target{TargetType: "account_action", TargetID: id}, nil)
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT t.device_id, d.hostname, t.site_id, t.status, t.reason, t.results::text, t.finished_at
		FROM account_action_targets t JOIN devices d ON d.id = t.device_id WHERE t.action_id = $1 ORDER BY d.hostname, t.device_id`, found.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	targets := []Target{}
	for rows.Next() {
		var t Target
		var results string
		var finished sql.NullTime
		if err := rows.Scan(&t.DeviceID, &t.Hostname, &t.SiteID, &t.Status, &t.Reason, &results, &finished); err != nil {
			return nil, err
		}
		if t.Results, err = jsonord.Parse([]byte(results)); err != nil {
			return nil, err
		}
		if finished.Valid {
			at := httpx.Time(finished.Time)
			t.FinishedAt = &at
		}
		found.Summary.add(t.Status, 1)
		targets = append(targets, t)
	}
	found.Targets = &targets
	return &found.Action, rows.Err()
}

// HelperAction helper’ga beriladigan amal.
type HelperAction struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Accounts any    `json:"accounts"`
}

// Pending `pendingAccountActionOf`: qurilmaning eng eski kutilayotgan amali; muddati o‘tgani worker ulgurmagan bo‘lsa ham
// berilmaydi.
func (s *Service) Pending(ctx context.Context, deviceID string) (*HelperAction, error) {
	var out HelperAction
	var accounts string
	err := s.DB.QueryRowContext(ctx, `SELECT a.id, a.type, a.accounts::text FROM account_action_targets t
		JOIN account_actions a ON a.id = t.action_id
		WHERE t.device_id = $1 AND t.status = 'pending' AND a.expires_at > $2 ORDER BY a.created_at, a.id LIMIT 1`,
		deviceID, s.now()).Scan(&out.ID, &out.Type, &accounts)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if out.Accounts, err = jsonord.Parse([]byte(accounts)); err != nil {
		return nil, err
	}
	return &out, nil
}

// Report qurilma natijasi. Muddati o‘tgan target ham yoziladi (helper amalni bajarib bo‘lgan); yakunlangani o‘zgarmaydi.
func (s *Service) Report(ctx context.Context, device deviceauth.Device, actionID, corr string, results []Result) error {
	denied := &httpx.APIError{Code: "scope_denied"}
	if !httpx.IsUUID(actionID) {
		return denied
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Qator qulfi: parallel natija va muddat tugashi navbatma-navbat bajariladi.
	var status, organizationID, siteID string
	err = tx.QueryRowContext(ctx, `SELECT status, organization_id, site_id FROM account_action_targets WHERE action_id = $1 AND device_id = $2 FOR UPDATE`,
		actionID, device.ID).Scan(&status, &organizationID, &siteID)
	if err == sql.ErrNoRows {
		return denied
	}
	if err != nil {
		return err
	}
	if status == "done" || status == "failed" {
		return nil
	}
	var kind, text string
	if err := tx.QueryRowContext(ctx, `SELECT type, accounts::text FROM account_actions WHERE id = $1`, actionID).Scan(&kind, &text); err != nil {
		return err
	}
	var accounts []string
	if err := json.Unmarshal([]byte(text), &accounts); err != nil {
		return err
	}
	// `done` — faqat har so‘ralgan hisob bajarilgan va birorta xato yo‘q bo‘lsa.
	succeeded := map[string]bool{}
	done := true
	for _, r := range results {
		if r.Outcome == "done" {
			succeeded[strings.ToLower(r.Account)] = true
		} else {
			done = false
		}
	}
	for _, name := range accounts {
		done = done && succeeded[strings.ToLower(name)]
	}
	status, outcome := "failed", "failed"
	if done {
		status, outcome = "done", "succeeded"
	}
	stored, err := jsonord.Marshal(results)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE account_action_targets SET status = $3, results = $4::jsonb, finished_at = $5, updated_at = $5
		WHERE action_id = $1 AND device_id = $2`, actionID, device.ID, status, string(stored), s.now()); err != nil {
		return err
	}
	if err := auditResult(ctx, tx, organizationID, siteID, device.ID, outcome, corr,
		map[string]any{"actionId": actionID, "type": kind, "status": status, "results": results}); err != nil {
		return err
	}
	return tx.Commit()
}

// ExpireDue olinmagan amallar muddati tugagach `expired` (maintenance ishchisi). Shartli update: natija kelgan targetga
// tegilmaydi. tx va corr — chaqiruvchiniki (bitta tranzaksiya, bitta correlation id).
func ExpireDue(ctx context.Context, tx *sql.Tx, at time.Time, corr string) (int, error) {
	rows, err := tx.QueryContext(ctx, `UPDATE account_action_targets t SET status = 'expired', finished_at = $1, updated_at = $1
		FROM account_actions a WHERE a.id = t.action_id AND t.status = 'pending' AND a.expires_at <= $1
		RETURNING t.action_id, t.device_id, t.organization_id, t.site_id, a.type`, at)
	if err != nil {
		return 0, err
	}
	type target struct{ action, device, org, site, kind string }
	var expired []target
	for rows.Next() {
		var e target
		if err := rows.Scan(&e.action, &e.device, &e.org, &e.site, &e.kind); err != nil {
			rows.Close()
			return 0, err
		}
		expired = append(expired, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	for _, e := range expired {
		if err := auditResult(ctx, tx, e.org, e.site, e.device, "failed", corr,
			map[string]any{"actionId": e.action, "type": e.kind, "status": "expired"}); err != nil {
			return 0, err
		}
	}
	return len(expired), nil
}
