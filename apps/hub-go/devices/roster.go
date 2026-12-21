package devices

import (
	"context"
	"database/sql"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

// Companion yurak urishi: 30 soniyadan yangi bo‘lsa online (packages/domain presence.ts).
const staleAfterMS = 30_000

type Companion struct {
	Presence        string      `json:"presence"`
	LastHeartbeatAt *httpx.Time `json:"lastHeartbeatAt"`
}

// Device maydon tartibi Nest `present()` dagidek (ETag shunga bog‘liq).
type Device struct {
	ID            string     `json:"id"`
	SiteID        string     `json:"siteId"`
	RoomID        *string    `json:"roomId"`
	Hostname      string     `json:"hostname"`
	EnrolledAt    httpx.Time `json:"enrolledAt"`
	Companion     Companion  `json:"companion"`
	Agent         string     `json:"agent"`
	Capabilities  any        `json:"capabilities"`
	HelperVersion *string    `json:"helperVersion"`
}

// Roster GET /rooms/:roomId/devices va GET /sites/:siteId/devices. Now nil bo‘lsa soat vaqti.
// Agents sayt bo‘yicha MeshAgent holati: mesh node ID -> ulangan. nil yoki xato bo‘lsa bog‘langan qurilma `unknown`
// (Nest’dagi "MeshCentral javob bermayapti" holati).
// shortcut: cmd/hub Agents’ni hozircha nil beradi (MeshCentral adapteri Go’da yo‘q), shuning uchun bog‘langan qurilma doim `unknown`.
// Task 15 (adapter) uni to‘ldiradi; room-devices.e2e.ts dagi test.todo shuni kuzatadi.
type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type Roster struct {
	DB     *sql.DB
	Now    func() time.Time
	Agents func(ctx context.Context, siteID string) (map[string]bool, error)
}

func (r *Roster) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

// List GET /rooms/:roomId/devices.
func (r *Roster) List(ctx context.Context, a *access.Actor, corr, roomID string) ([]Device, error) {
	return r.list(ctx, a, corr, "room", roomID)
}

// ListSite GET /sites/:siteId/devices.
func (r *Roster) ListSite(ctx context.Context, a *access.Actor, corr, siteID string) ([]Device, error) {
	return r.list(ctx, a, corr, "site", siteID)
}

// list devices.service.ts `list`: topilmagan, yaroqsiz va begona xona/sayt bir xil rad etiladi.
func (r *Roster) list(ctx context.Context, a *access.Actor, corr, scope, scopeID string) ([]Device, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	var id, siteID string
	query := map[string]string{
		"room": `SELECT id, site_id FROM rooms WHERE id = $1 AND organization_id = $2`,
		"site": `SELECT id, id FROM sites WHERE id = $1 AND organization_id = $2`,
	}[scope]
	if httpx.IsUUID(scopeID) {
		err := r.DB.QueryRowContext(ctx, query, scopeID, a.OrganizationID).Scan(&id, &siteID)
		if err != nil && err != sql.ErrNoRows {
			return nil, err
		}
	}
	on := audit.Target{TargetType: scope, TargetID: scopeID}
	if id == "" {
		return nil, access.Deny(ctx, r.DB, a, corr, "device.read", on, nil)
	}
	on.TargetID = id
	target := access.Target{OrganizationID: a.OrganizationID, SiteID: &siteID}
	if scope == "room" {
		target.RoomID = id
	}
	if err := access.Require(ctx, r.DB, a, corr, "device.read", target, on); err != nil {
		return nil, err
	}
	rows, err := r.DB.QueryContext(ctx, `SELECT d.id, d.site_id, d.room_id, d.hostname, d.enrolled_at, d.last_heartbeat_at, d.helper_status::text,
		d.helper_status_at, c.report::text, m.mesh_node_id
		FROM devices d LEFT JOIN device_capabilities c ON c.device_id = d.id LEFT JOIN mesh_bindings m ON m.device_id = d.id
		WHERE d.`+scope+`_id = $1 AND d.retired_at IS NULL ORDER BY d.hostname ASC, d.id ASC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var found []rawDevice
	var ids []string
	for rows.Next() {
		var x rawDevice
		if err := rows.Scan(&x.d.ID, &x.d.SiteID, &x.d.RoomID, &x.d.Hostname, &x.enrolled, &x.heartbeat, &x.helper, &x.helperAt, &x.report, &x.node); err != nil {
			return nil, err
		}
		found = append(found, x)
		ids = append(ids, x.d.ID)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	locked, err := lockedDevices(ctx, r.DB, ids)
	if err != nil {
		return nil, err
	}
	var agents map[string]bool
	for _, x := range found {
		if x.node.Valid && r.Agents != nil {
			if agents, err = r.Agents(ctx, siteID); err != nil {
				agents = nil // adapter javob bermasa ro‘yxat baribir qaytadi (unknown)
			}
			break
		}
	}
	now := r.now()
	out := make([]Device, 0, len(found))
	for _, x := range found {
		agent := "unbound"
		if x.node.Valid {
			agent = "unknown"
			if online, ok := agents[x.node.String]; agents != nil && ok {
				agent = map[bool]string{true: "online", false: "offline"}[online]
			}
		}
		d, err := x.present(agent, locked[x.d.ID], now)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, nil
}

// rawDevice bazadan o‘qilgan qator: present uni Nest `present()` ko‘rinishiga aylantiradi.
type rawDevice struct {
	d                    Device
	heartbeat, helperAt  sql.NullTime
	helper, report, node sql.NullString
	enrolled             time.Time
}

// present devices.service.ts `present`: presence, effective capability’lar va helper versiyasi joriy vaqt bilan.
func (x rawDevice) present(agent string, locked bool, now time.Time) (Device, error) {
	d := x.d
	d.EnrolledAt = httpx.Time(x.enrolled)
	d.Companion = Companion{Presence: "never"}
	if x.heartbeat.Valid {
		beat := httpx.Time(x.heartbeat.Time)
		d.Companion = Companion{Presence: "stale", LastHeartbeatAt: &beat}
		if now.UnixMilli()-x.heartbeat.Time.UnixMilli() < staleAfterMS {
			d.Companion.Presence = "online"
		}
	}
	d.Agent = agent
	var report any
	if x.report.Valid {
		var err error
		if report, err = jsonord.Parse([]byte(x.report.String)); err != nil {
			return d, err
		}
	}
	var helperAt *time.Time
	if x.helperAt.Valid {
		helperAt = &x.helperAt.Time
	}
	d.Capabilities = Effective(report, []byte(x.helper.String), helperAt, locked, now.UnixMilli())
	if h := ParseHelper([]byte(x.helper.String)); h != nil {
		d.HelperVersion = &h.Version
	}
	return d, nil
}

// lockedDevices hub bo‘yicha hozir bloklangan qurilmalar: faol darsdagi overlay’i yopiq a’zolar.
func lockedDevices(ctx context.Context, q queryer, ids []string) (map[string]bool, error) {
	out := map[string]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT DISTINCT ld.device_id FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
		WHERE ld.device_id = ANY($1::uuid[]) AND ld.released_at IS NULL AND l.status = 'active' AND ld.overlay_locked`, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}
