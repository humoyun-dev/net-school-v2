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
	// MeshAgent o‘chirilib qayta o‘rnatildi: eski node o‘chiq, yangisi hali ulanmagan, keyin ulandi.
	fake.SetNode("n7", meshcentral.FakeNode{Domain: "", Name: "x", Online: false, RName: &rname})
	if _, err := m.AutoBind(ctx, auth, "c"); apiCode(err) != "conflict/mesh_node_not_found" {
		t.Fatalf("yangi node hali yo‘q: %v", err)
	}
	fake.SetNode("n7b", meshcentral.FakeNode{Domain: "", Name: "x", Online: true, RName: &rname})
	if moved, err := m.AutoBind(ctx, auth, "c"); err != nil || moved != "n7b" {
		t.Fatalf("qayta bog‘lash: %s %v", moved, err)
	}
	var rows, released int
	c.DB.QueryRow(`SELECT count(*) FROM mesh_bindings WHERE device_id = $1 AND mesh_node_id = 'n7b'`, device).Scan(&rows)
	c.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE action = 'device.unbind' AND target_id = $1 AND details->>'meshNodeId' = 'n7'`, device).Scan(&released)
	if rows != 1 || released != 1 {
		t.Fatal("bitta bog‘lanish va audit", rows, released)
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

// Default domain’ni ikki bino bo‘lishadi: har biri faqat o‘z guruhidagi node’larni ko‘radi va bog‘laydi.
func TestMeshSharedDomain(t *testing.T) {
	c := testdb.NewClassroom(t)
	ctx := t.Context()
	fake := meshcentral.NewFake()
	m := &MeshBinding{DB: c.DB, Mesh: &remotesessions.Mesh{Factory: fake.Factory, InstanceID: "local"}, admin: &Admin{DB: c.DB}}
	actor := &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: c.Org}}}
	device := c.Device(t, c.Room, nil)
	fake.SetNode("a1", meshcentral.FakeNode{Name: "a1", Online: true, Group: "mesh//a"})
	fake.SetNode("b1", meshcentral.FakeNode{Name: "b1", Online: true, Group: "mesh//b"})
	fake.SetNode("x1", meshcentral.FakeNode{Name: "x1", Online: true, Group: "mesh//x"})
	names := func(site string) string {
		t.Helper()
		nodes, err := m.Nodes(ctx, actor, "c", site)
		if err != nil {
			t.Fatal(err)
		}
		out := ""
		for _, n := range nodes {
			out += n.Name + " "
		}
		return out
	}
	if _, err := m.ConfigureDomain(ctx, actor, "c", c.Site, ""); err != nil {
		t.Fatal(err)
	}
	if got := names(c.Site); got != "a1 b1 x1 " {
		t.Fatalf("yolg‘iz bino butun domain’ni ko‘radi: %q", got)
	}
	if _, err := m.ConfigureDomain(ctx, actor, "c", c.OtherSite, ""); err != nil {
		t.Fatalf("ikkinchi bino default domain’ga qo‘shilmadi: %v", err)
	}
	// Guruhi hali yo‘q bino hech narsa ko‘rmaydi; guruh o‘rnatuvchi auditi yoki nomi bo‘yicha topiladi.
	if got := names(c.OtherSite); got != "" {
		t.Fatalf("guruhsiz bino: %q", got)
	}
	if _, err := c.DB.Exec(`INSERT INTO audit_events (organization_id, site_id, action, target_type, target_id, result, correlation_id, details)
		VALUES ($1, $2, 'mesh.agent_installer', 'site', $3, 'succeeded', gen_random_uuid(), '{"meshid":"mesh//a"}')`, c.Org, c.Site, c.Site); err != nil {
		t.Fatal(err)
	}
	var other string
	c.DB.QueryRow(`SELECT name FROM sites WHERE id = $1`, c.OtherSite).Scan(&other)
	fake.SetGroup(SiteGroupName(other), "mesh//b")
	if a, b := names(c.Site), names(c.OtherSite); a != "a1 " || b != "b1 " {
		t.Fatalf("binolar ajralmadi: %q %q", a, b)
	}
	for _, node := range []string{"b1", "x1"} {
		if _, err := m.Bind(ctx, actor, "c", device, node); apiCode(err) != "conflict/mesh_node_not_found" {
			t.Fatalf("begona guruh node’i %s: %v", node, err)
		}
	}
	if _, err := m.Bind(ctx, actor, "c", device, "a1"); err != nil {
		t.Fatal(err)
	}
}
