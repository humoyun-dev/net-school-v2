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

// Roster GET /rooms/:roomId/devices. Now nil bo‘lsa soat vaqti.
// shortcut: MeshAgent holati hisoblanmaydi (MeshCentral adapteri Go’da yo‘q), bog‘langan qurilma doim `unknown`; Nest
// MeshCentral ulangan bo‘lsa `online`/`offline` beradi. MeshCentral adapteri ko‘chirilganda `agents` xaritasi shu yerda to‘ldiriladi.
type Roster struct {
	DB  *sql.DB
	Now func() time.Time
}

func (r *Roster) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *Roster) List(ctx context.Context, a *access.Actor, corr, roomID string) ([]Device, error) {
	var id, siteID string
	if httpx.IsUUID(roomID) {
		err := r.DB.QueryRowContext(ctx, `SELECT id, site_id FROM rooms WHERE id = $1 AND organization_id = $2`, roomID, a.OrganizationID).Scan(&id, &siteID)
		if err != nil && err != sql.ErrNoRows {
			return nil, err
		}
	}
	on := audit.Target{TargetType: "room", TargetID: roomID}
	if id == "" {
		return nil, access.Deny(ctx, r.DB, a, corr, "device.read", on, nil)
	}
	on.TargetID = id
	if err := access.Require(ctx, r.DB, a, corr, "device.read", access.Target{OrganizationID: a.OrganizationID, SiteID: &siteID, RoomID: id}, on); err != nil {
		return nil, err
	}
	rows, err := r.DB.QueryContext(ctx, `SELECT d.id, d.site_id, d.room_id, d.hostname, d.enrolled_at, d.last_heartbeat_at, d.helper_status::text,
		d.helper_status_at, c.report::text, m.mesh_node_id IS NOT NULL
		FROM devices d LEFT JOIN device_capabilities c ON c.device_id = d.id LEFT JOIN mesh_bindings m ON m.device_id = d.id
		WHERE d.room_id = $1 AND d.retired_at IS NULL ORDER BY d.hostname ASC, d.id ASC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type raw struct {
		d                   Device
		heartbeat, helperAt sql.NullTime
		helper, report      sql.NullString
		bound               bool
		enrolled            time.Time
	}
	var found []raw
	var ids []string
	for rows.Next() {
		var x raw
		if err := rows.Scan(&x.d.ID, &x.d.SiteID, &x.d.RoomID, &x.d.Hostname, &x.enrolled, &x.heartbeat, &x.helper, &x.helperAt, &x.report, &x.bound); err != nil {
			return nil, err
		}
		found = append(found, x)
		ids = append(ids, x.d.ID)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	locked, err := r.locked(ctx, ids)
	if err != nil {
		return nil, err
	}
	now := r.now()
	out := make([]Device, 0, len(found))
	for _, x := range found {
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
		d.Agent = "unbound"
		if x.bound {
			d.Agent = "unknown"
		}
		var report any
		if x.report.Valid {
			if report, err = jsonord.Parse([]byte(x.report.String)); err != nil {
				return nil, err
			}
		}
		var helperAt *time.Time
		if x.helperAt.Valid {
			helperAt = &x.helperAt.Time
		}
		d.Capabilities = Effective(report, []byte(x.helper.String), helperAt, locked[d.ID], now.UnixMilli())
		if h := ParseHelper([]byte(x.helper.String)); h != nil {
			d.HelperVersion = &h.Version
		}
		out = append(out, d)
	}
	return out, nil
}

// locked hub bo‘yicha hozir bloklangan qurilmalar: faol darsdagi overlay’i yopiq a’zolar.
func (r *Roster) locked(ctx context.Context, ids []string) (map[string]bool, error) {
	out := map[string]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := r.DB.QueryContext(ctx, `SELECT DISTINCT ld.device_id FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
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
