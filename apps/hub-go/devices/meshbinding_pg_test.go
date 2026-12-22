package devices

import (
	"errors"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

func apiCode(err error) string {
	var api *httpx.APIError
	switch {
	case errors.As(err, &api):
		return api.Code + "/" + api.Reason
	case errors.Is(err, access.ErrDenied):
		return "scope_denied/"
	case err == nil:
		return ""
	}
	return err.Error()
}

func TestMeshBinding(t *testing.T) {
	c := testdb.NewClassroom(t)
	ctx := t.Context()
	clock := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)
	fake := meshcentral.NewFake()
	mesh := &remotesessions.Mesh{Factory: fake.Factory, InstanceID: "local"}
	admin := &Admin{DB: c.DB, Now: func() time.Time { return clock }}
	m := &MeshBinding{DB: c.DB, Mesh: mesh, admin: admin}
	actor := &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: c.Org}}}
	device := c.Device(t, c.Room, nil)

	// Domain sozlanmagan bino: MeshCentral yo‘llari capability_unavailable.
	if _, err := m.Bind(ctx, actor, "c", device, "n1"); apiCode(err) != "capability_unavailable/" {
		t.Fatalf("domensiz: %v", err)
	}
	if _, err := (&MeshBinding{DB: c.DB, Mesh: &remotesessions.Mesh{}, admin: admin}).Nodes(ctx, actor, "c", c.Site); apiCode(err) != "capability_unavailable/" {
		t.Fatalf("sozlanmagan: %v", err)
	}
	site, err := m.ConfigureDomain(ctx, actor, "c", c.Site, "dom-a")
	if err != nil || site.ID != c.Site || site.MeshDomainID != "dom-a" {
		t.Fatal(err)
	}
	if _, err := m.ConfigureDomain(ctx, actor, "c", c.OtherSite, "dom-a"); apiCode(err) != "conflict/mesh_domain_taken" {
		t.Fatalf("band domen: %v", err)
	}
	fake.SetNode("n1", meshcentral.FakeNode{Domain: "dom-a", Name: "pc-01", Online: true})
	fake.SetNode("n2", meshcentral.FakeNode{Domain: "dom-a", Name: "pc-02"})
	if _, err := m.Bind(ctx, actor, "c", device, "missing"); apiCode(err) != "conflict/mesh_node_not_found" {
		t.Fatalf("noma’lum node: %v", err)
	}
	bound, err := m.Bind(ctx, actor, "c", device, "n1")
	if err != nil || bound.Agent != "online" || bound.ID != device {
		t.Fatalf("%+v %v", bound, err)
	}
	if again, err := m.Bind(ctx, actor, "c", device, "n1"); err != nil || again.Agent != "online" {
		t.Fatal("takroriy bog‘lash", err)
	}
	if _, err := m.Bind(ctx, actor, "c", device, "n2"); apiCode(err) != "conflict/device_bound_elsewhere" {
		t.Fatalf("boshqa node: %v", err)
	}
	other := c.Device(t, c.Room, nil)
	if _, err := m.Bind(ctx, actor, "c", other, "n1"); apiCode(err) != "conflict/device_bound_elsewhere" {
		t.Fatalf("band node: %v", err)
	}
	nodes, err := m.Nodes(ctx, actor, "c", c.Site)
	if err != nil || len(nodes) != 2 || nodes[0].BoundDeviceID == nil || *nodes[0].BoundDeviceID != device || nodes[1].BoundDeviceID != nil || nodes[1].AgentOnline {
		t.Fatalf("%+v %v", nodes, err)
	}
	if _, err := m.ConfigureDomain(ctx, actor, "c", c.Site, "dom-b"); apiCode(err) != "conflict/site_has_bound_devices" {
		t.Fatalf("bog‘langan qurilmali bino: %v", err)
	}
	if _, err := m.ConfigureDomain(ctx, actor, "c", c.Site, "dom-a"); err != nil {
		t.Fatal("o‘sha domen", err)
	}
	// Roster va lock-state MeshAgent holati.
	if agents, err := Agents(ctx, c.DB, mesh, c.Site); err != nil || !agents["n1"] || agents["n2"] {
		t.Fatalf("%v %v", agents, err)
	}
	status := &AgentStatus{DB: c.DB, Now: func() time.Time { return clock }, Mesh: mesh}
	if status.Online(ctx, device) != nil {
		t.Fatal("birinchi so‘rov keshsiz bo‘lishi kerak")
	}
	deadline := time.Now().Add(5 * time.Second)
	for online := status.Online(ctx, device); online == nil || !*online; online = status.Online(ctx, device) {
		if time.Now().After(deadline) {
			t.Fatal("kesh to‘lmadi")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Online(ctx, other) != nil {
		t.Fatal("bog‘lanmagan qurilma")
	}
	// Bog‘lanish uzilsa qurilmaning sessiyalari ham yopiladi.
	session := ""
	if err := c.DB.QueryRow(`INSERT INTO remote_sessions (organization_id, site_id, room_id, device_id, actor_user_id, mode, status, opened_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, 'view', 'active', $6, $7) RETURNING id`, c.Org, c.Site, c.Room, device, c.SiteAdmin, clock, clock.Add(time.Minute)).Scan(&session); err != nil {
		t.Fatal(err)
	}
	if err := m.Unbind(ctx, actor, "c", device); err != nil {
		t.Fatal(err)
	}
	var reason string
	c.DB.QueryRow(`SELECT close_reason FROM remote_sessions WHERE id = $1`, session).Scan(&reason)
	if reason != "device_left" {
		t.Fatal(reason)
	}
	if err := m.Unbind(ctx, actor, "c", device); apiCode(err) != "conflict/" {
		t.Fatalf("bog‘lanmagan: %v", err)
	}
}

func TestMeshAutoBind(t *testing.T) {
	c := testdb.NewClassroom(t)
	ctx := t.Context()
	fake := meshcentral.NewFake()
	admin := &Admin{DB: c.DB}
	m := &MeshBinding{DB: c.DB, Mesh: &remotesessions.Mesh{Factory: fake.Factory, InstanceID: "local"}, admin: admin}
	if _, err := c.DB.Exec(`UPDATE sites SET mesh_domain_id = '' WHERE id = $1`, c.Site); err != nil {
		t.Fatal(err)
	}
	device := c.Device(t, c.Room, nil)
	if _, err := c.DB.Exec(`UPDATE devices SET hostname = 'PC-07.lan' WHERE id = $1`, device); err != nil {
		t.Fatal(err)
	}
	auth := deviceauth.Device{ID: device, OrganizationID: c.Org, SiteID: c.Site}
	if _, err := m.AutoBind(ctx, auth, "c"); apiCode(err) != "conflict/mesh_node_not_found" {
		t.Fatalf("guruhsiz: %v", err)
	}
	fake.SetGroup(SiteGroupName("A bino"), "mesh//g1")
	rname := "pc-07"
	fake.SetNode("n7", meshcentral.FakeNode{Domain: "", Name: "x", Online: true, RName: &rname})
	fake.SetNode("n8", meshcentral.FakeNode{Domain: "", Name: "pc-07", Online: true, Group: "mesh//other"})
	node, err := m.AutoBind(ctx, auth, "c")
	if err != nil || node != "n7" {
		t.Fatalf("%s %v", node, err)
	}
	var via string
	c.DB.QueryRow(`SELECT details->>'via' FROM audit_events WHERE action = 'device.bind' AND target_id = $1`, device).Scan(&via)
	if via != "auto" {
		t.Fatal(via)
	}
	if again, err := m.AutoBind(ctx, auth, "c"); err != nil || again != "n7" {
		t.Fatal("takror", err)
	}
	twin := c.Device(t, c.Room, nil)
	fake.SetNode("n9", meshcentral.FakeNode{Domain: "", Name: "pc-09", Online: true})
	fake.SetNode("n10", meshcentral.FakeNode{Domain: "", Name: "PC-09", Online: true})
	c.DB.Exec(`UPDATE devices SET hostname = 'pc-09' WHERE id = $1`, twin)
	if _, err := m.AutoBind(ctx, deviceauth.Device{ID: twin, OrganizationID: c.Org, SiteID: c.Site}, "c"); apiCode(err) != "conflict/mesh_node_ambiguous" {
		t.Fatalf("ikki nomzod: %v", err)
	}
	if _, err := m.AutoBind(ctx, deviceauth.Device{ID: "00000000-0000-4000-8000-000000000009", OrganizationID: c.Org, SiteID: c.Site}, "c"); apiCode(err) != "unauthenticated/" {
		t.Fatalf("yo‘q qurilma: %v", err)
	}
}
