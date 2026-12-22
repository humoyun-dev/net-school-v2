package campus

// campus-actions.service.ts: markazdagi amallar navbati (yaratish, ro‘yxat, bekor qilish, muddat) va paket yuklab olish.

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
)

const (
	// actionTTL kampus amalni shu vaqtgacha olmasa — expired (kech bajarilgan "o‘chirish" anti-maqsad).
	actionTTL = 10 * time.Minute
	// noAnswer yetkazilgan, lekin javobsiz qolgan amal shuncha vaqtdan keyin expired/no_answer (kech natija baribir olinadi).
	noAnswer = 10 * time.Minute
	// packageGrace tugagan amal paketi shuncha vaqt yuklab olinadi (yarim yuklangan amalni tugatish uchun).
	packageGrace = 24 * time.Hour
	createScope  = "POST /campus-hubs/:id/actions"
)

// Action contracts `campusActionSchema`.
type Action struct {
	ID          string      `json:"id"`
	HubID       string      `json:"hubId"`
	Kind        string      `json:"kind"`
	Payload     any         `json:"payload"`
	RequestedBy requester   `json:"requestedBy"`
	CreatedAt   httpx.Time  `json:"createdAt"`
	ExpiresAt   httpx.Time  `json:"expiresAt"`
	DeliveredAt *httpx.Time `json:"deliveredAt"`
	Status      string      `json:"status"`
	Result      any         `json:"result"`
	UpdatedAt   httpx.Time  `json:"updatedAt"`
}

const actionColumns = `a.id, a.hub_id, a.kind, a.payload::text, a.requested_by, u.display_name, a.created_at, a.expires_at,
	a.delivered_at, a.status, a.result::text, a.updated_at FROM campus_actions a JOIN users u ON u.id = a.requested_by`

func scanAction(row scanner) (*Action, error) {
	var a Action
	var payload, result sql.NullString
	var created, expires, updated time.Time
	var deliveredAt sql.NullTime
	if err := row.Scan(&a.ID, &a.HubID, &a.Kind, &payload, &a.RequestedBy.ID, &a.RequestedBy.Name, &created, &expires, &deliveredAt,
		&a.Status, &result, &updated); err != nil {
		return nil, err
	}
	a.CreatedAt, a.ExpiresAt, a.UpdatedAt, a.DeliveredAt = httpx.Time(created), httpx.Time(expires), httpx.Time(updated), timePtr(deliveredAt)
	var err error
	if a.Payload, err = stored(payload); err != nil {
		return nil, err
	}
	a.Result, err = stored(result)
	return &a, err
}

var permissions = map[string]string{"power": "power.manage", "baseline": "policy.manage", "software": "software.deploy"}

// snapshotCount ko‘lam faqat kampus snapshot’idagi id’lardan; son snapshot bo‘yicha (kampus o‘z hisobini alohida tekshiradi).
func snapshotCount(snapshot *jsonord.Obj, scope power.Scope) (int, error) {
	known, field := "sites", "siteId"
	switch scope.Kind {
	case "rooms":
		known, field = "rooms", "roomId"
	case "devices":
		known, field = "devices", "id"
	}
	ids := map[string]bool{}
	for _, item := range arrayOf(snapshot, known) {
		id, _ := item.Get("id").(string)
		ids[strings.ToLower(id)] = true
	}
	wanted := map[string]bool{}
	for _, id := range scope.IDs {
		if id = strings.ToLower(id); !ids[id] {
			return 0, validation("Scope is not in the campus snapshot")
		}
		wanted[id] = true
	}
	n := 0
	for _, d := range arrayOf(snapshot, "devices") {
		if v, ok := d.Get(field).(string); ok && wanted[strings.ToLower(v)] {
			n++
		}
	}
	return n, nil
}

func arrayOf(o *jsonord.Obj, key string) []*jsonord.Obj {
	items, _ := o.Get(key).([]any)
	out := make([]*jsonord.Obj, 0, len(items))
	for _, item := range items {
		if v, ok := item.(*jsonord.Obj); ok {
			out = append(out, v)
		}
	}
	return out
}

// plan amalning bazaga yoziladigan payload’i va audit tafsiloti (snapshot va katalog bo‘yicha tekshiruvlar).
func (s *Central) plan(ctx context.Context, organizationID string, in createInput, snapshot *jsonord.Obj) (*jsonord.Obj, map[string]any, error) {
	payload := in.payload
	if in.kind == "baseline" {
		for _, site := range arrayOf(snapshot, "sites") {
			id, _ := site.Get("id").(string)
			if !strings.EqualFold(id, in.base.siteID) {
				continue
			}
			var current *int
			if b, ok := site.Get("baseline").(*jsonord.Obj); ok {
				v, _ := b.Get("version").(float64)
				n := int(v)
				current = &n
			}
			// Snapshot eskirgan bo‘lishi mumkin — kampus baribir o‘zi tekshiradi; bu yerda aniq xato erta qaytadi.
			if (current == nil) != (in.base.expected == nil) || current != nil && *current != *in.base.expected {
				return nil, nil, conflict("Site baseline version differs from the campus snapshot", "")
			}
			return payload, map[string]any{"siteId": in.base.siteID, "expectedVersion": in.base.expected}, nil
		}
		return nil, nil, validation("Site is not in the campus snapshot")
	}

	scope, confirm := in.power.Scope, in.power.Confirm
	if in.kind == "software" {
		scope, confirm = in.soft.scope, &in.soft.confirm
	}
	count, err := snapshotCount(snapshot, scope)
	if err != nil {
		return nil, nil, err
	}
	if count == 0 {
		return nil, nil, conflict("No devices in scope", "")
	}
	if err := power.RequireConfirmation(count, confirm); err != nil {
		return nil, nil, err
	}
	if in.kind == "power" {
		return payload, map[string]any{"type": in.power.Type, "scope": scope.Summary(), "deviceCount": count}, nil
	}

	var id, format, name, version, fileName, sha string
	var size int64
	err = s.DB.QueryRowContext(ctx, `SELECT id, format, name, version, file_name, size, sha256 FROM software_packages
		WHERE id = $1 AND organization_id = $2 AND retired_at IS NULL`, in.packageID, organizationID).
		Scan(&id, &format, &name, &version, &fileName, &size, &sha)
	if err == sql.ErrNoRows {
		return nil, nil, validation("Package is missing or retired")
	}
	if err != nil {
		return nil, nil, err
	}
	kind := software.KindOf(format)
	if (in.soft.kind == "update") != (kind == "netschool") {
		return nil, nil, validation("This package cannot be used for this action")
	}
	payload = payload.Clone()
	payload.Delete("packageId")
	pkg := jsonord.NewObj()
	for _, field := range []struct {
		key   string
		value any
	}{{"id", id}, {"kind", kind}, {"name", name}, {"version", version}, {"fileName", fileName}, {"size", float64(size)}, {"sha256", sha}} {
		pkg.Set(field.key, field.value)
	}
	payload.Set("package", pkg)
	return payload, map[string]any{"type": in.soft.kind, "packageId": in.packageID, "sha256": sha, "scope": scope.Summary(), "deviceCount": count}, nil
}

// Create POST /campus-hubs/:id/actions: 201, idempotent.
func (s *Central) Create(ctx context.Context, a *access.Actor, corr, hubID, key string, in createInput) (int, json.RawMessage, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	permission := permissions[in.kind]
	on := audit.Target{TargetType: "campus_hub", TargetID: hubID}
	if err := s.require(ctx, a, corr, permission, on); err != nil {
		return 0, nil, err
	}
	h, err := s.hub(ctx, a, corr, permission, hubID)
	if err != nil {
		return 0, nil, err
	}
	// Mahalliy P2g bilan bir xil: netschool yangilanishi uchun software.publish ham kerak.
	if in.kind == "software" && in.soft.kind == "update" {
		if err := s.require(ctx, a, corr, "software.publish", audit.Target{TargetType: "software_package", TargetID: in.packageID}); err != nil {
			return 0, nil, err
		}
	}
	// Hub so‘rov xeshida: bir kalit bilan boshqa hub’ga yuborilgani conflict.
	request := map[string]any{"hubId": h.id, "kind": in.kind, "payload": in.payload}
	saved, err := idempotency.Replay(ctx, s.DB, a.UserID, createScope, key, request)
	if err != nil {
		return 0, nil, err
	}
	if saved != nil {
		return saved.Status, saved.Body, nil
	}
	if h.revoked {
		return 0, nil, conflict("Campus hub is revoked", "campus_revoked")
	}
	if !h.lastSyncAt.Valid || s.now().Sub(h.lastSyncAt.Time) > Stale {
		return 0, nil, conflict("Campus hub has not synced recently", "campus_stale")
	}
	// Sinxronlangan hub’da snapshot bor (sync ikkalasini birga yozadi).
	var text string
	if err := s.DB.QueryRowContext(ctx, `SELECT snapshot::text FROM campus_hubs WHERE id = $1`, h.id).Scan(&text); err != nil {
		return 0, nil, err
	}
	parsed, err := jsonord.Parse([]byte(text))
	if err != nil {
		return 0, nil, err
	}
	snapshot, _ := parsed.(*jsonord.Obj)
	payload, details, err := s.plan(ctx, a.OrganizationID, in, snapshot)
	if err != nil {
		return 0, nil, err
	}
	stored, err := jsonord.Marshal(payload)
	if err != nil {
		return 0, nil, err
	}
	now := s.now()
	return idempotency.Run(ctx, s.DB, a.UserID, createScope, key, request, http.StatusCreated, func(tx *sql.Tx) (any, error) {
		var id string
		if err := tx.QueryRowContext(ctx, `INSERT INTO campus_actions (organization_id, hub_id, kind, payload, requested_by, created_at, expires_at, status, updated_at)
			VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, 'pending', $6) RETURNING id`,
			a.OrganizationID, h.id, in.kind, string(stored), a.UserID, now, now.Add(actionTTL)).Scan(&id); err != nil {
			return nil, err
		}
		details["hubId"], details["kind"] = h.id, in.kind
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &a.OrganizationID, ActorUserID: &a.UserID, Action: "campus.action_created",
			TargetType: "campus_action", TargetID: id, Result: "succeeded", Details: details}, corr); err != nil {
			return nil, err
		}
		return scanAction(tx.QueryRowContext(ctx, `SELECT `+actionColumns+` WHERE a.id = $1`, id))
	})
}

// ListActions GET /campus-hubs/:id/actions: yangidan eskiga.
func (s *Central) ListActions(ctx context.Context, a *access.Actor, corr, hubID string, limit int) ([]*Action, error) {
	if err := s.admin(ctx, a, corr, hubID); err != nil {
		return nil, err
	}
	h, err := s.hub(ctx, a, corr, "site.create", hubID)
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT `+actionColumns+` WHERE a.hub_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT $2`, h.id, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Action{}
	for rows.Next() {
		action, err := scanAction(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, action)
	}
	return out, rows.Err()
}

// Cancel faqat pending (kampus hali olmagan). Allaqachon bekor qilingan — idempotent, audit qayta yozilmaydi.
func (s *Central) Cancel(ctx context.Context, a *access.Actor, corr, hubID, actionID string) (*Action, error) {
	if err := s.admin(ctx, a, corr, hubID); err != nil {
		return nil, err
	}
	h, err := s.hub(ctx, a, corr, "site.create", hubID)
	if err != nil {
		return nil, err
	}
	var id string
	err = sql.ErrNoRows
	if httpx.IsUUID(actionID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id FROM campus_actions WHERE id = $1 AND hub_id = $2`, actionID, h.id).Scan(&id)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, "site.create", audit.Target{TargetType: "campus_action", TargetID: actionID}, nil)
	}
	if err != nil {
		return nil, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var org string
	err = tx.QueryRowContext(ctx, `UPDATE campus_actions SET status = 'cancelled', updated_at = $2 WHERE id = $1 AND status = 'pending'
		RETURNING organization_id`, id, s.now()).Scan(&org)
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	if err == nil {
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, ActorUserID: &a.UserID, Action: "campus.action_cancelled",
			TargetType: "campus_action", TargetID: id, Result: "succeeded", Details: map[string]any{"hubId": h.id}}, corr); err != nil {
			return nil, err
		}
	}
	out, err := scanAction(tx.QueryRowContext(ctx, `SELECT `+actionColumns+` WHERE a.id = $1`, id))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	if out.Status != "cancelled" {
		return nil, conflict("Only a pending action can be cancelled", "")
	}
	return out, nil
}

// ExpireDue `expireDue` (maintenance): muddatida yetkazilmagan amal — expired; yetkazilgan, lekin javobsiz qolgan —
// expired/no_answer (endi qayta yuborilmaydi). Shartli update: har amalga audit bir marta.
func ExpireDue(ctx context.Context, tx *sql.Tx, now time.Time, corr string) error {
	type expired struct {
		id, org, hub, kind, reason string
		expiresAt                  time.Time
	}
	var all []expired
	const returning = ` RETURNING id, organization_id, hub_id, kind, expires_at`
	for _, step := range []struct {
		reason, query string
		args          []any
	}{
		{"not_delivered", `UPDATE campus_actions SET status = 'expired', result = '{"code":"not_delivered","summary":{}}'::jsonb, updated_at = $1
			WHERE status = 'pending' AND expires_at <= $1` + returning, []any{now}},
		{"no_answer", `UPDATE campus_actions SET status = 'expired', result = '{"code":"no_answer","summary":{}}'::jsonb, updated_at = $1
			WHERE status = 'delivered' AND result IS NULL AND expires_at <= $2` + returning, []any{now, now.Add(-noAnswer)}},
	} {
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
			TargetID: e.id, Result: "succeeded",
			Details: map[string]any{"hubId": e.hub, "kind": e.kind, "reason": e.reason, "expiresAt": iso(e.expiresAt)}}, corr); err != nil {
			return err
		}
	}
	return nil
}

// Package hub faqat o‘z `software` amali havola qilgan paketni oladi: amal ochiq yoki so‘nggi 24 soatda yaratilgan.
// Boshqasi — scope_denied.
func (s *Central) Package(ctx context.Context, hub Authenticated, sha256 string) (path string, size int64, err error) {
	denied := &httpx.APIError{Code: "scope_denied"}
	if !httpx.IsSHA256Hex(sha256) {
		return "", 0, denied
	}
	var fileName string
	err = s.DB.QueryRowContext(ctx, `SELECT (payload->'package'->>'size')::bigint, payload->'package'->>'fileName' FROM campus_actions
		WHERE hub_id = $1 AND kind = 'software' AND payload->'package'->>'sha256' = $2
		AND (status IN ('pending', 'delivered') OR created_at >= $3) LIMIT 1`, hub.ID, sha256, s.now().Add(-packageGrace)).Scan(&size, &fileName)
	if err == sql.ErrNoRows || err == nil && s.PackagesDir == "" {
		return "", 0, denied
	}
	if err != nil {
		return "", 0, err
	}
	return software.PackageFile(s.PackagesDir, sha256, software.FormatOf(fileName)), size, nil
}
