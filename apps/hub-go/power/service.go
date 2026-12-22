package power

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
	"github.com/lib/pq"
)

const (
	previewScope = "POST /power-actions/preview"
	previewTTL   = 10 * time.Minute
	createScope  = "POST /power-actions"
	insertChunk  = 1_000
)

// Service quvvat amallari va jadvallari (power.service.ts, power-schedules.service.ts). Now nil bo‘lsa soat vaqti;
// Mesh nil yoki sozlanmagan bo‘lsa preview onlayn sonlari null.
type Service struct {
	DB   *sql.DB
	Now  func() time.Time
	Mesh *remotesessions.Mesh
}

// now JS `Date.now()` kabi millisekundgacha.
func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// iso `Date.toISOString()` (audit details ichida).
func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func (s *Service) authorize(ctx context.Context, a *access.Actor, corr string, scope Scope) ([]string, error) {
	return Authorize(ctx, s.DB, a, corr, "power.manage", scope, audit.Target{TargetType: "power_scope", TargetID: scope.Kind})
}

// previewHash sha256(canonical([so‘rov, qurilmalar])): Nest yozgan token Go’da, Go yozgani Nest’da ham o‘tadi.
func previewHash(request map[string]any, found []Device) (string, error) {
	text, err := canonjson.Canonical([]any{request, found})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:]), nil
}

// Preview contracts `powerPreviewSchema`; agentOnline/agentOffline null — MeshCentral javob bermadi.
type Preview struct {
	PreviewToken string `json:"previewToken"`
	DeviceCount  int    `json:"deviceCount"`
	Unbound      int    `json:"unbound"`
	AgentOnline  *int   `json:"agentOnline"`
	AgentOffline *int   `json:"agentOffline"`
}

// Preview POST /power-actions/preview: tasdiq tokeni shu foydalanuvchi, so‘rov va qurilmalar tarkibiga bir marta.
func (s *Service) Preview(ctx context.Context, a *access.Actor, corr string, in Request) (*Preview, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	if _, err := s.authorize(ctx, a, corr, in.Scope); err != nil {
		return nil, err
	}
	found, err := Resolve(ctx, s.DB, a.OrganizationID, in.Scope)
	if err != nil {
		return nil, err
	}
	var bound []Device
	for _, d := range found {
		if d.Bound {
			bound = append(bound, d)
		}
	}
	out := &Preview{PreviewToken: uuid.New(), DeviceCount: len(found), Unbound: len(found) - len(bound)}
	if online, ok := s.onlineCount(ctx, bound); ok {
		offline := len(bound) - online
		out.AgentOnline, out.AgentOffline = &online, &offline
	}
	hash, err := previewHash(in.values(), found)
	if err != nil {
		return nil, err
	}
	if _, err := s.DB.ExecContext(ctx, `INSERT INTO idempotency_keys (actor_user_id, scope, key, request_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
		a.UserID, previewScope, out.PreviewToken, hash, s.now()); err != nil {
		return nil, err
	}
	return out, nil
}

// onlineCount bog‘langan qurilmalardan nechtasining agenti online; MeshCentral javob bermasa ok=false.
func (s *Service) onlineCount(ctx context.Context, bound []Device) (int, bool) {
	if len(bound) == 0 {
		return 0, true
	}
	ids := make([]string, len(bound))
	var siteIDs []string
	for i, d := range bound {
		ids[i] = d.ID
		if !slices.Contains(siteIDs, d.SiteID) {
			siteIDs = append(siteIDs, d.SiteID)
		}
	}
	domains, err := s.pairs(ctx, `SELECT id, mesh_domain_id FROM sites WHERE id = ANY($1::uuid[])`, siteIDs)
	if err != nil {
		return 0, false
	}
	nodes, err := s.pairs(ctx, `SELECT device_id, mesh_node_id FROM mesh_bindings WHERE device_id = ANY($1::uuid[])`, ids)
	if err != nil {
		return 0, false
	}
	online := 0
	for site, domain := range domains {
		up, ok := s.onlineNodes(ctx, site, domain)
		if !ok {
			return 0, false
		}
		for _, d := range bound {
			if node := nodes[d.ID]; d.SiteID == site && node != nil && up[*node] {
				online++
			}
		}
	}
	return online, true
}

// pairs ikki ustunli (uuid, matn|null) so‘rov natijasi.
func (s *Service) pairs(ctx context.Context, query string, ids []string) (map[string]*string, error) {
	rows, err := s.DB.QueryContext(ctx, query, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]*string{}
	for rows.Next() {
		var id string
		var value *string
		if err := rows.Scan(&id, &value); err != nil {
			return nil, err
		}
		out[id] = value
	}
	return out, rows.Err()
}

func (s *Service) onlineNodes(ctx context.Context, siteID string, domain *string) (map[string]bool, bool) {
	port, _, err := s.Mesh.Port(siteID, domain)
	if err != nil {
		return nil, false
	}
	var list []meshcentral.DeviceSnapshot
	if list, err = port.ListDevices(ctx, siteID); err != nil {
		return nil, false
	}
	up := map[string]bool{}
	for _, d := range list {
		if d.AgentOnline {
			up[d.Upstream.NodeID] = true
		}
	}
	return up, true
}

// confirmed `confirmedDevices`: qurilmalar ro‘yxati va tasdiq. Ko‘p qurilmada preview token bir marta, 10 daqiqa ichida
// va aynan shu so‘rov va tarkib uchun ishlaydi.
func (s *Service) confirmed(ctx context.Context, tx *sql.Tx, a *access.Actor, in Request) ([]Device, error) {
	found, err := Resolve(ctx, tx, a.OrganizationID, in.Scope)
	if err != nil {
		return nil, err
	}
	if err := RequireConfirmation(len(found), in.Confirm); err != nil {
		return nil, err
	}
	// ADR 0024: kampus markazdan tayyor amal oladi, mahalliy qurilmalar soni yuqorida tekshirildi.
	if a.Central != nil || len(found) <= 1 && in.PreviewToken == nil && in.Confirm == nil {
		return found, nil
	}
	required := &httpx.APIError{Code: "confirmation_required"}
	if in.PreviewToken == nil || in.Confirm == nil || *in.Confirm != len(found) {
		return nil, required
	}
	hash, err := previewHash(in.confirmable(), found)
	if err != nil {
		return nil, err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM idempotency_keys WHERE actor_user_id = $1 AND scope = $2 AND key = $3 AND request_hash = $4
		AND created_at > $5`, a.UserID, previewScope, *in.PreviewToken, hash, s.now().Add(-previewTTL))
	if err != nil {
		return nil, err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		if err != nil {
			return nil, err
		}
		return nil, required
	}
	return found, nil
}

// Summary har holat soni (umumiy "success" yo‘q).
type Summary struct {
	Pending   int `json:"pending"`
	Sent      int `json:"sent"`
	Succeeded int `json:"succeeded"`
	Failed    int `json:"failed"`
	Unknown   int `json:"unknown"`
	Cancelled int `json:"cancelled"`
}

func (s *Summary) add(status string, n int) {
	for i, p := range []*int{&s.Pending, &s.Sent, &s.Succeeded, &s.Failed, &s.Unknown, &s.Cancelled} {
		if TargetStatuses[i] == status {
			*p += n
		}
	}
}

// Target amalning bitta qurilmasi; maydon tartibi Nest `view` dagidek.
type Target struct {
	DeviceID   string      `json:"deviceId"`
	Hostname   string      `json:"hostname"`
	SiteID     string      `json:"siteId"`
	RoomID     *string     `json:"roomId"`
	Status     string      `json:"status"`
	Reason     *string     `json:"reason"`
	SentAt     *httpx.Time `json:"sentAt"`
	ForcedAt   *httpx.Time `json:"forcedAt"`
	FinishedAt *httpx.Time `json:"finishedAt"`
}

// Action contracts `powerActionSchema`. Targets faqat GET /power-actions/:id da.
type Action struct {
	ID          string      `json:"id"`
	Type        string      `json:"type"`
	Scope       any         `json:"scope"`
	Status      string      `json:"status"`
	RunAt       httpx.Time  `json:"runAt"`
	ScheduleID  *string     `json:"scheduleId"`
	RequestedBy *string     `json:"requestedBy"`
	CreatedAt   httpx.Time  `json:"createdAt"`
	CompletedAt *httpx.Time `json:"completedAt"`
	Summary     Summary     `json:"summary"`
	Targets     *[]Target   `json:"targets,omitempty"`
}

func timePtr(t sql.NullTime) *httpx.Time {
	if !t.Valid {
		return nil
	}
	v := httpx.Time(t.Time)
	return &v
}

// scopeValue saqlangan jsonb ko‘lami Nest (JSON.parse) tartibida.
func scopeValue(text string) (any, error) { return jsonord.Parse([]byte(text)) }

// storedScope bazadagi ko‘lam (so‘rov chegaralarisiz: dars tugashidagi qayta yuklash ko‘p qurilmali bo‘lishi mumkin).
func storedScope(text string) (Scope, error) {
	var v struct {
		Kind      string   `json:"kind"`
		SiteIDs   []string `json:"siteIds"`
		RoomIDs   []string `json:"roomIds"`
		DeviceIDs []string `json:"deviceIds"`
	}
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		return Scope{}, err
	}
	return Scope{Kind: v.Kind, IDs: append(append(v.SiteIDs, v.RoomIDs...), v.DeviceIDs...)}, nil
}

func view(ctx context.Context, q Queryer, id string, withTargets bool) (*Action, error) {
	out := &Action{ID: id}
	var scope string
	var runAt, createdAt time.Time
	var completed sql.NullTime
	if err := q.QueryRowContext(ctx, `SELECT id, type, scope::text, status, run_at, schedule_id, requested_by, created_at, completed_at
		FROM power_actions WHERE id = $1`, id).Scan(&out.ID, &out.Type, &scope, &out.Status, &runAt, &out.ScheduleID, &out.RequestedBy,
		&createdAt, &completed); err != nil {
		return nil, err
	}
	var err error
	if out.Scope, err = scopeValue(scope); err != nil {
		return nil, err
	}
	out.RunAt, out.CreatedAt, out.CompletedAt = httpx.Time(runAt), httpx.Time(createdAt), timePtr(completed)
	rows, err := q.QueryContext(ctx, `SELECT t.device_id, d.hostname, t.site_id, d.room_id, t.status, t.reason, t.sent_at, t.forced_at, t.finished_at
		FROM power_action_targets t JOIN devices d ON d.id = t.device_id WHERE t.action_id = $1 ORDER BY d.hostname, t.device_id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	targets := []Target{}
	for rows.Next() {
		var t Target
		var sent, forced, finished sql.NullTime
		if err := rows.Scan(&t.DeviceID, &t.Hostname, &t.SiteID, &t.RoomID, &t.Status, &t.Reason, &sent, &forced, &finished); err != nil {
			return nil, err
		}
		t.SentAt, t.ForcedAt, t.FinishedAt = timePtr(sent), timePtr(forced), timePtr(finished)
		out.Summary.add(t.Status, 1)
		targets = append(targets, t)
	}
	if withTargets {
		out.Targets = &targets
	}
	return out, rows.Err()
}

// Create POST /power-actions: 202, idempotent; runAt kelajakda bo‘lsa `scheduled`.
func (s *Service) Create(ctx context.Context, a *access.Actor, corr, key string, in Request) (int, json.RawMessage, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	now := s.now()
	runAt := now
	if in.RunAt != nil {
		runAt, _ = httpx.ParseDateTime(*in.RunAt)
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
	if runAt.After(now.Add(maxLead)) {
		return 0, nil, &httpx.APIError{Code: "validation_failed", Message: "runAt is too far ahead"}
	}
	// Eskirgan vaqt (masalan kechagi so‘rovning qayta urinishi) hozir bajarilmaydi.
	if runAt.Before(now.Add(-MissedGrace)) {
		return 0, nil, &httpx.APIError{Code: "validation_failed", Message: "runAt is in the past"}
	}
	return idempotency.Run(ctx, s.DB, a.UserID, createScope, key, request, http.StatusAccepted, func(tx *sql.Tx) (any, error) {
		found, err := s.confirmed(ctx, tx, a, in)
		if err != nil {
			return nil, err
		}
		if len(found) == 0 {
			return nil, &httpx.APIError{Code: "conflict", Message: "No devices in scope"}
		}
		scheduled := runAt.After(now)
		status, at := "running", now
		if scheduled {
			status, at = "scheduled", runAt
		}
		scope, err := jsonord.Marshal(in.Scope.Request())
		if err != nil {
			return nil, err
		}
		var id string
		if err := tx.QueryRowContext(ctx, `INSERT INTO power_actions (organization_id, type, scope, site_ids, status, run_at, requested_by, created_at)
			VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8) RETURNING id`,
			a.OrganizationID, in.Type, string(scope), pq.Array(sites), status, at, a.UserID, now).Scan(&id); err != nil {
			return nil, err
		}
		if !scheduled {
			if err := Materialize(ctx, tx, id, now, found); err != nil {
				return nil, err
			}
		}
		if err := audit.Write(ctx, tx, entry(a.OrganizationID, sites, &a.UserID, "power.request", "power_action", id, a.Stamp(map[string]any{
			"type": in.Type, "scope": in.Scope.Summary(), "deviceCount": len(found), "runAt": iso(at)})), corr); err != nil {
			return nil, err
		}
		return view(ctx, tx, id, false)
	})
}

// entry muvaffaqiyatli audit yozuvi; ko‘lam bitta binoda bo‘lsa site_id qo‘yiladi.
func entry(organizationID string, sites []string, actor *string, action, targetType, targetID string, details map[string]any) audit.Entry {
	e := audit.Entry{OrganizationID: &organizationID, ActorUserID: actor, Action: action, TargetType: targetType, TargetID: targetID,
		Result: "succeeded", Details: details}
	if len(sites) == 1 {
		e.SiteID = &sites[0]
	}
	return e
}

// Materialize amal boshlanadi: joriy ko‘lam (yoki tasdiqlangan qurilmalar) bo‘yicha targetlar (bog‘lanmagan → failed),
// status `running`, birinchi to‘lqin darhol.
func Materialize(ctx context.Context, tx *sql.Tx, actionID string, now time.Time, confirmed []Device) error {
	var organizationID, scopeText string
	if err := tx.QueryRowContext(ctx, `SELECT organization_id, scope::text FROM power_actions WHERE id = $1`, actionID).Scan(&organizationID, &scopeText); err != nil {
		return err
	}
	if confirmed == nil {
		scope, err := storedScope(scopeText)
		if err != nil {
			return err
		}
		if confirmed, err = Resolve(ctx, tx, organizationID, scope); err != nil {
			return err
		}
	}
	// Bo‘laklab: butun universitet — minglab qurilma.
	for chunk := range slices.Chunk(confirmed, insertChunk) {
		ids, sites, bound := make([]string, len(chunk)), make([]string, len(chunk)), make([]bool, len(chunk))
		for i, d := range chunk {
			ids[i], sites[i], bound[i] = d.ID, d.SiteID, d.Bound
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO power_action_targets (action_id, device_id, organization_id, site_id, status, reason, finished_at, updated_at)
			SELECT $1, d, $2, s, CASE WHEN b THEN 'pending' ELSE 'failed' END, CASE WHEN b THEN NULL ELSE 'unbound' END,
			CASE WHEN b THEN NULL ELSE $6::timestamptz END, $6::timestamptz FROM unnest($3::uuid[], $4::uuid[], $5::bool[]) AS x(d, s, b)`,
			actionID, organizationID, pq.Array(ids), pq.Array(sites), pq.Array(bound), now); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, `UPDATE power_actions SET status = 'running', next_wave_at = $2 WHERE id = $1`, actionID, now)
	return err
}

// List GET /power-actions: org admin — hammasi; site admin/IT — faqat ko‘lami o‘z site’larida bo‘lganlar.
func (s *Service) List(ctx context.Context, a *access.Actor, limit int) ([]*Action, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	out := []*Action{}
	visible, all := VisibleSites(*a)
	if !all && len(visible) == 0 {
		return out, nil
	}
	query, args := `SELECT id, scope->>'kind', site_ids FROM power_actions WHERE organization_id = $1`, []any{a.OrganizationID}
	if !all {
		query, args = query+` AND scope->>'kind' <> 'organization' AND site_ids <@ $2::uuid[]`, append(args, pq.Array(visible))
	}
	query += ` ORDER BY created_at DESC, id DESC LIMIT $` + strconv.Itoa(len(args)+1)
	rows, err := s.DB.QueryContext(ctx, query, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	ids, err := manageable(rows, *a, "power.manage")
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		v, err := view(ctx, s.DB, id, false)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

// manageable (id, ko‘lam turi, site_ids) qatorlaridan ko‘ra oladiganlarining id’lari (SQL filtri ustidan ikkinchi himoya).
func manageable(rows *sql.Rows, a access.Actor, action string) ([]string, error) {
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id, kind string
		var sites []string
		if err := rows.Scan(&id, &kind, pq.Array(&sites)); err != nil {
			return nil, err
		}
		if CanManage(a, a.OrganizationID, kind, sites, action) {
			ids = append(ids, id)
		}
	}
	return ids, rows.Err()
}

// find bitta amal yoki jadval: topilmasa yoki ruxsat yo‘q bo‘lsa audit qilingan 403. table faqat shu paket doimiylari.
func (s *Service) find(ctx context.Context, a *access.Actor, corr, table, targetType, id string) (sites []string, actionType string, err error) {
	if a == nil {
		return nil, "", access.ErrUnauthenticated
	}
	var kind string
	err = sql.ErrNoRows
	if httpx.IsUUID(id) {
		err = s.DB.QueryRowContext(ctx, `SELECT scope->>'kind', site_ids, type FROM `+table+` WHERE id = $1 AND organization_id = $2`,
			id, a.OrganizationID).Scan(&kind, pq.Array(&sites), &actionType)
	}
	if err != nil && err != sql.ErrNoRows {
		return nil, "", err
	}
	if err == sql.ErrNoRows || !CanManage(*a, a.OrganizationID, kind, sites, "power.manage") {
		return nil, "", access.Deny(ctx, s.DB, a, corr, "power.manage", audit.Target{TargetType: targetType, TargetID: id}, nil)
	}
	return sites, actionType, nil
}

// View amal targetlarsiz, ruxsat tekshirilmaydi (kampus executor’i o‘zi boshlagan amalni kuzatadi).
func View(ctx context.Context, q Queryer, id string) (*Action, error) { return view(ctx, q, id, false) }

// Get GET /power-actions/:id (targetlar bilan).
func (s *Service) Get(ctx context.Context, a *access.Actor, corr, id string) (*Action, error) {
	if _, _, err := s.find(ctx, a, corr, "power_actions", "power_action", id); err != nil {
		return nil, err
	}
	return view(ctx, s.DB, id, true)
}

// Cancel POST /power-actions/:id/cancel: rejalashtirilgani bekor; ishlayotganida faqat navbatdagi targetlar (yuborilganlari
// kuzatuvda qoladi).
func (s *Service) Cancel(ctx context.Context, a *access.Actor, corr, id string) (*Action, error) {
	sites, _, err := s.find(ctx, a, corr, "power_actions", "power_action", id)
	if err != nil {
		return nil, err
	}
	now := s.now()
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var actionID, status string
	if err := tx.QueryRowContext(ctx, `SELECT id, status FROM power_actions WHERE id = $1 FOR UPDATE`, id).Scan(&actionID, &status); err != nil {
		return nil, err
	}
	var cancelled int64
	switch status {
	case "scheduled":
		if _, err := tx.ExecContext(ctx, `UPDATE power_actions SET status = 'cancelled', completed_at = $2 WHERE id = $1`, actionID, now); err != nil {
			return nil, err
		}
	case "running":
		res, err := tx.ExecContext(ctx, `UPDATE power_action_targets SET status = 'cancelled', finished_at = $2, updated_at = $2
			WHERE action_id = $1 AND status = 'pending'`, actionID, now)
		if err != nil {
			return nil, err
		}
		if cancelled, err = res.RowsAffected(); err != nil {
			return nil, err
		}
	}
	if err := audit.Write(ctx, tx, entry(a.OrganizationID, sites, &a.UserID, "power.cancel", "power_action", actionID,
		map[string]any{"previousStatus": status, "cancelledTargets": cancelled}), corr); err != nil {
		return nil, err
	}
	out, err := view(ctx, tx, actionID, false)
	if err != nil {
		return nil, err
	}
	return out, tx.Commit()
}
