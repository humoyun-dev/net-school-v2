package devices

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

func TestRosterPresenceCapabilitiesAndScope(t *testing.T) {
	db := testdb.New(t)
	scan := func(q string, args ...any) string {
		var id string
		if err := db.QueryRow(q, args...).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	org := scan(`INSERT INTO organizations (name) VALUES ('M') RETURNING id`)
	site := scan(`INSERT INTO sites (organization_id, name) VALUES ($1, 'A') RETURNING id`, org)
	room := scan(`INSERT INTO rooms (organization_id, site_id, name) VALUES ($1, $2, '101') RETURNING id`, org, site)
	clock := time.Date(2026, 12, 21, 8, 0, 0, 456_000_000, time.UTC)
	device := func(hostname string, heartbeat *time.Time, retired bool) string {
		id := scan(`INSERT INTO devices (organization_id, site_id, room_id, hostname, public_key, key_fingerprint, enrolled_at, last_heartbeat_at, retired_at)
			VALUES ($1, $2, $3, $4, '\x01', $4, $5, $6, CASE WHEN $7 THEN now() END) RETURNING id`, org, site, room, hostname, clock.Add(-time.Hour), heartbeat, retired)
		return id
	}
	fresh, old := clock.Add(-29_999*time.Millisecond), clock.Add(-30*time.Second)
	online, stale, never := device("a", &fresh, false), device("b", &old, false), device("c", nil, false)
	device("d", &fresh, true)
	if _, err := db.Exec(`INSERT INTO device_capabilities (device_id, organization_id, report, reported_at) VALUES ($1, $2,
		'{"os": "windows", "architecture": "x64", "capabilities": {"classroom.overlay": {"state": "available", "enforcement": "soft"}}, "desktopSession": "windows", "protocolVersion": 1}', now())`, online, org); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE devices SET helper_status_at = $2, helper_status = '{"cad": "off", "hook": "off", "policy": "off", "version": "9.9", "ip": "180.181.0.43", "meshAgent": "running", "companion": "running", "processGuard": "off"}' WHERE id = $1`, online, clock); err != nil {
		t.Fatal(err)
	}
	// mesh_bindings sayt domeniga FK bilan bog‘langan: avval domen beriladi.
	if _, err := db.Exec(`UPDATE sites SET mesh_domain_id = '' WHERE id = $1`, site); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO mesh_bindings (device_id, organization_id, site_id, mesh_instance_id, mesh_domain_id, mesh_node_id) VALUES ($1, $2, $3, 'local', '', 'n1')`, stale, org, site); err != nil {
		t.Fatal(err)
	}
	admin := &access.Actor{UserID: "00000000-0000-4000-8000-000000000001", OrganizationID: org, Assignments: []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: org}}}
	r := &Roster{DB: db, Now: func() time.Time { return clock }}
	list, err := r.List(t.Context(), admin, "corr", room)
	if err != nil || len(list) != 3 || list[0].ID != online || list[1].ID != stale || list[2].ID != never {
		t.Fatalf("%+v %v", list, err)
	}
	if list[0].Companion.Presence != "online" || list[1].Companion.Presence != "stale" || list[2].Companion.Presence != "never" {
		t.Fatalf("presence: %+v", list)
	}
	if list[0].Agent != "unbound" || list[1].Agent != "unknown" || list[0].HelperVersion == nil || *list[0].HelperVersion != "9.9" || list[0].IP != "180.181.0.43" || list[1].HelperVersion != nil {
		t.Fatalf("agent/helper: %+v", list)
	}
	// MeshAgent manbai: ulangan/uzilgan va xato (Nest: MeshCentral javob bermasa `unknown`).
	for _, c := range []struct {
		agents map[string]bool
		err    error
		want   string
	}{{map[string]bool{"n1": true}, nil, "online"}, {map[string]bool{"n1": false}, nil, "offline"},
		{map[string]bool{}, nil, "unknown"}, {nil, errors.New("mesh down"), "unknown"}} {
		r.Agents = func(context.Context, string) (map[string]bool, error) { return c.agents, c.err }
		got, err := r.List(t.Context(), admin, "corr", room)
		if err != nil || got[1].Agent != c.want || got[0].Agent != "unbound" {
			t.Fatalf("%+v: %q %v", c, got[1].Agent, err)
		}
	}
	r.Agents = nil
	if list[0].Locked || list[1].Locked {
		t.Fatalf("darssiz bloklangan: %+v", list)
	}
	if raw, _ := jsonord.Marshal(list[0].Capabilities); string(raw) != `{"os":"windows","architecture":"x64","capabilities":{"classroom.overlay":{"state":"available","enforcement":"hard"},"classroom.sas_block":{"state":"available"}},"desktopSession":"windows","protocolVersion":1}` {
		t.Fatalf("capabilities: %s", raw)
	}
	if list[1].Capabilities != nil {
		t.Fatalf("hisobotsiz qurilma null: %v", list[1].Capabilities)
	}
	// Faol dars overlay’i qulflasa va komponentlar `off` bo‘lsa daraja soft.
	lesson := scan(`INSERT INTO lessons (organization_id, site_id, room_id, teacher_user_id, title, status, started_at, scheduled_end_at) VALUES ($1, $2, $3, $4, 't', 'active', now(), now() + interval '1 hour') RETURNING id`, org, site, room,
		scan(`INSERT INTO users (organization_id, username, display_name, password_hash) VALUES ($1, 'u', 'U', 'x') RETURNING id`, org))
	if _, err := db.Exec(`INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id, overlay_locked) VALUES ($1, $2, $3, $4, true)`, lesson, online, org, site); err != nil {
		t.Fatal(err)
	}
	if list, _ = r.List(t.Context(), admin, "corr", room); len(list) == 0 || list[0].Capabilities == nil {
		t.Fatal("qulflangan qurilma")
	} else if raw, _ := jsonord.Marshal(list[0].Capabilities); !strings.Contains(string(raw), `"enforcement":"soft","reason":"hook_failed"`) {
		t.Fatalf("locked: %s", raw)
	}
	// Panel katagi bloklanganini shu maydondan biladi (oxirgi buyruqdan emas), o‘chiq kompyuterda ham.
	if site, err := r.ListSite(t.Context(), admin, "corr", site); err != nil || !list[0].Locked || list[1].Locked || !site[0].Locked || site[1].Locked {
		t.Fatalf("locked maydoni: %+v %+v %v", list, site, err)
	}
	if raw, _ := json.Marshal(list[2]); !strings.HasSuffix(string(raw), `,"helperVersion":null,"locked":false}`) {
		t.Fatalf("maydon tartibi: %s", raw)
	}
	other := scan(`INSERT INTO organizations (name) VALUES ('X') RETURNING id`)
	foreign := &access.Actor{UserID: admin.UserID, OrganizationID: other, Assignments: []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: other}}}
	for _, id := range []string{room, "garbage"} {
		if _, err := r.List(t.Context(), foreign, "corr-deny", id); !errors.Is(err, access.ErrDenied) {
			t.Fatalf("%s: %v", id, err)
		}
	}
	var n int
	var tid sql.NullString
	db.QueryRow(`SELECT count(*), max(target_id) FROM audit_events WHERE correlation_id = 'corr-deny' AND action = 'device.read' AND result = 'denied' AND site_id IS NULL AND target_type = 'room'`).Scan(&n, &tid)
	if n != 2 {
		t.Fatalf("rad etish auditi: %d", n)
	}
}
