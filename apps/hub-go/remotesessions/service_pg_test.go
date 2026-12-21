package remotesessions

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/lib/pq"
)

type fixture struct {
	*testdb.Classroom
	mesh *meshcentral.Fake
	up   *gateway.FakeUpstream
	svc  *Service
	now  time.Time
}

func newFixture(t *testing.T) *fixture {
	c := testdb.NewClassroom(t)
	f := &fixture{Classroom: c, mesh: meshcentral.NewFake(), up: &gateway.FakeUpstream{}, now: time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)}
	gw := gateway.New(gateway.Options{Upstream: f.up, PublicOrigin: "https://gw.example"})
	f.svc = &Service{DB: c.DB, Now: func() time.Time { return f.now }, Mesh: &Mesh{Factory: f.mesh.Factory, InstanceID: "local"}, Gateway: gw}
	gw.OnSessionEnded(f.svc.CloseEnded)
	f.exec(t, `UPDATE sites SET mesh_domain_id = 'dom-a' WHERE id = $1`, c.Site)
	return f
}

func (f *fixture) exec(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := f.DB.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) actor(id, role string, site *string, rooms ...string) *access.Actor {
	return &access.Actor{UserID: id, OrganizationID: f.Org, RoomIDs: rooms,
		Assignments: []access.Assignment{{Role: role, OrganizationID: f.Org, SiteID: site}}}
}
func (f *fixture) teacher() *access.Actor { return f.actor(f.Teacher, "teacher", &f.Site, f.Room) }
func (f *fixture) peer() *access.Actor    { return f.actor(f.Peer, "teacher", &f.Site, f.Room) }
func (f *fixture) admin() *access.Actor   { return f.actor(f.SiteAdmin, "school_admin", &f.Site) }

// device MeshCentral’da bog‘langan qurilma; online — agent ulangan.
func (f *fixture) device(t *testing.T, online bool) string {
	id := f.Device(t, f.Room, nil)
	f.mesh.SetNode("node-"+id, meshcentral.FakeNode{Domain: "dom-a", Name: "pc", Online: online})
	f.exec(t, `INSERT INTO mesh_bindings (device_id, organization_id, site_id, mesh_instance_id, mesh_domain_id, mesh_node_id)
		VALUES ($1, $2, $3, 'local', 'dom-a', $4)`, id, f.Org, f.Site, "node-"+id)
	return id
}

func code(err error) string {
	var api *httpx.APIError
	switch {
	case errors.As(err, &api):
		return api.Code
	case errors.Is(err, access.ErrDenied):
		return "scope_denied"
	case errors.Is(err, idempotency.ErrConflict):
		return "conflict"
	case err == nil:
		return ""
	}
	return err.Error()
}

func TestOpenGates(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	device := f.device(t, true)
	offline := f.device(t, false)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.now)
	status, view, err := f.svc.Open(ctx, f.teacher(), "c1", lesson, "key-00000001", device, "view")
	if err != nil || status != 201 || view.Status != "active" || view.Mode != "view" || view.Lease != nil || *view.LessonID != lesson ||
		time.Time(view.ExpiresAt).Sub(time.Time(view.OpenedAt)) != 30*time.Second {
		t.Fatalf("%d %+v %v", status, view, err)
	}
	if f.up.OpenedCount() != 1 || f.up.Opened[0].NodeID != "node-"+device || f.up.Opened[0].DomainID != "dom-a" {
		t.Fatalf("upstream: %+v", f.up.Opened)
	}
	// Takroriy so‘rov yangi sessiya yaratmaydi.
	if status, again, err := f.svc.Open(ctx, f.teacher(), "c1", lesson, "key-00000001", device, "view"); err != nil || status != 201 || again.ID != view.ID || f.up.OpenedCount() != 1 {
		t.Fatalf("takror: %v", err)
	}
	var audits int
	f.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE action = 'remote_session.open' AND target_id = $1`, view.ID).Scan(&audits)
	if audits != 1 {
		t.Fatalf("audit: %d", audits)
	}
	_, ctl, err := f.svc.Open(ctx, f.teacher(), "c2", lesson, "key-00000002", device, "control")
	if err != nil || ctl.Lease == nil || ctl.Lease.Fencing == "" {
		t.Fatalf("control: %+v %v", ctl, err)
	}
	// Ikkinchi controller control_busy: sessiya ham, upstream principal ham yo‘q.
	opened := f.up.OpenedCount()
	if _, _, err := f.svc.Open(ctx, f.admin(), "c3", lesson, "key-00000003", device, "control"); code(err) != "control_busy" || f.up.OpenedCount() != opened {
		t.Fatalf("control_busy: %v", err)
	}
	if _, _, err := f.svc.Open(ctx, f.teacher(), "c4", lesson, "key-00000004", offline, "view"); code(err) != "device_offline" {
		t.Fatalf("device_offline: %v", err)
	}
	outsider := f.Device(t, f.OtherRoom, nil)
	if _, _, err := f.svc.Open(ctx, f.teacher(), "c5", lesson, "key-00000005", outsider, "view"); code(err) != "scope_denied" {
		t.Fatalf("a’zo emas: %v", err)
	}
	unbound := f.Device(t, f.Room, nil)
	f.exec(t, `INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id, joined_at) VALUES ($1, $2, $3, $4, $5)`, lesson, unbound, f.Org, f.Site, f.now)
	if _, _, err := f.svc.Open(ctx, f.teacher(), "c6", lesson, "key-00000006", unbound, "view"); code(err) != "capability_unavailable" {
		t.Fatalf("bog‘lanmagan: %v", err)
	}
	f.exec(t, `INSERT INTO device_capabilities (device_id, organization_id, report, reported_at) VALUES ($1, $2,
		'{"capabilities": {"remote.desktop": {"state": "unavailable"}}}', now())`, offline, f.Org)
	if _, _, err := f.svc.Open(ctx, f.teacher(), "c7", lesson, "key-00000007", offline, "view"); code(err) != "capability_unavailable" {
		t.Fatalf("Companion rad etgan: %v", err)
	}
	if _, _, err := f.svc.Open(ctx, f.peer(), "c8", lesson, "key-00000008", device, "view"); code(err) != "scope_denied" {
		t.Fatalf("begona dars: %v", err)
	}
	f.mesh.SetFailing(true)
	if _, _, err := f.svc.Open(ctx, f.teacher(), "c9", lesson, "key-00000009", device, "view"); code(err) != "upstream_unavailable" {
		t.Fatalf("MeshCentral uzilgan: %v", err)
	}
	f.mesh.SetFailing(false)
	f.up.Failing = true
	if _, _, err := f.svc.Open(ctx, f.teacher(), "c10", lesson, "key-00000010", device, "view"); code(err) != "upstream_unavailable" {
		t.Fatalf("upstream xatosi: %v", err)
	}
	var reason string
	f.DB.QueryRow(`SELECT close_reason FROM remote_sessions WHERE status = 'closed' ORDER BY opened_at DESC, id LIMIT 1`).Scan(&reason)
	if reason != "upstream_failed" {
		t.Fatalf("yopilish sababi: %q", reason)
	}
	none := &Service{DB: f.DB, Mesh: &Mesh{}}
	if _, _, err := none.Open(ctx, f.teacher(), "c11", lesson, "key-00000011", device, "view"); code(err) != "capability_unavailable" {
		t.Fatalf("sozlanmagan: %v", err)
	}
	f.exec(t, `UPDATE lessons SET status = 'ended', ended_at = now(), end_reason = 'teacher' WHERE id = $1`, lesson)
	if _, _, err := f.svc.Open(ctx, f.teacher(), "c12", lesson, "key-00000012", device, "view"); code(err) != "conflict" {
		t.Fatalf("tugagan dars: %v", err)
	}
}

func TestTicketRenewClose(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	device := f.device(t, true)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.now)
	_, view, err := f.svc.Open(ctx, f.teacher(), "c1", lesson, "key-00000001", device, "control")
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := f.svc.IssueTicket(ctx, f.teacher(), "c", view.ID)
	if err != nil || !strings.HasPrefix(ticket.URL, "https://gw.example/rs/redeem?ticket=") || time.Time(ticket.ExpiresAt).IsZero() {
		t.Fatalf("%+v %v", ticket, err)
	}
	if _, err := f.svc.IssueTicket(ctx, f.admin(), "c", view.ID); code(err) != "scope_denied" {
		t.Fatalf("egasi emas: %v", err)
	}
	if _, err := f.svc.Renew(ctx, f.teacher(), "c", view.ID, nil); code(err) != "validation_failed" {
		t.Fatalf("fencing’siz: %v", err)
	}
	stale := "999999999"
	if _, err := f.svc.Renew(ctx, f.teacher(), "c", view.ID, &stale); code(err) != "conflict" {
		t.Fatalf("eski fencing: %v", err)
	}
	f.now = f.now.Add(10 * time.Second)
	renewed, err := f.svc.Renew(ctx, f.teacher(), "c", view.ID, &view.Lease.Fencing)
	if err != nil || time.Time(renewed.ExpiresAt) != f.now.Add(30*time.Second) || time.Time(renewed.Lease.ExpiresAt) != f.now.Add(30*time.Second) {
		t.Fatalf("%+v %v", renewed, err)
	}
	if got, err := f.svc.Get(ctx, f.admin(), "c", view.ID); err != nil || got.ID != view.ID {
		t.Fatal(err)
	}
	if _, err := f.svc.Get(ctx, f.teacher(), "c", "not-a-uuid"); code(err) != "scope_denied" {
		t.Fatal(err)
	}
	l := pq.NewListener(testdb.URL(t, f.DB), time.Second, time.Second, nil)
	t.Cleanup(func() { l.Close() })
	if err := l.Listen(ClosedChannel); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.Close(ctx, f.admin(), "c", view.ID); err != nil {
		t.Fatal(err)
	}
	select {
	case n := <-l.Notify:
		if n == nil || n.Extra != view.ID {
			t.Fatalf("ishora: %+v", n)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ishora kelmadi")
	}
	var status, reason string
	var leases, revokes int
	f.DB.QueryRow(`SELECT status, close_reason, (SELECT count(*) FROM control_leases), (SELECT count(*) FROM outbox WHERE topic = 'remote.revoke')
		FROM remote_sessions WHERE id = $1`, view.ID).Scan(&status, &reason, &leases, &revokes)
	if status != "closed" || reason != "admin" || leases != 0 || revokes != 1 {
		t.Fatalf("%s %s %d %d", status, reason, leases, revokes)
	}
	if _, err := f.svc.IssueTicket(ctx, f.teacher(), "c", view.ID); code(err) != "conflict" {
		t.Fatalf("yopiq sessiya: %v", err)
	}
}

func TestOpenForDeviceAndReconcile(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	device := f.device(t, true)
	status, view, err := f.svc.OpenForDevice(ctx, f.admin(), "c", device, "key-00000001", "view")
	if err != nil || status != 201 || view.LessonID != nil {
		t.Fatalf("%+v %v", view, err)
	}
	if _, _, err := f.svc.OpenForDevice(ctx, f.teacher(), "c", device, "key-00000002", "view"); code(err) != "scope_denied" {
		t.Fatalf("o‘qituvchi: %v", err)
	}
	// Darssiz sessiya bir soatdan keyin yangilanmaydi.
	f.now = f.now.Add(time.Hour)
	f.exec(t, `UPDATE remote_sessions SET expires_at = $2 WHERE id = $1`, view.ID, f.now.Add(time.Minute))
	if _, err := f.svc.Renew(ctx, f.admin(), "c", view.ID, nil); code(err) != "conflict" {
		t.Fatalf("muddat: %v", err)
	}
	principals := &fakePrincipals{list: []meshcentral.ListedPrincipal{{UserID: "u1", SessionID: view.ID}, {UserID: "u2", SessionID: "not-uuid"},
		{UserID: "u3", SessionID: strings.ToUpper(view.ID)}}}
	r := &Reconciler{DB: f.DB, Principals: principals}
	if closed, deleted, err := r.Reconcile(ctx, false); err != nil || closed != 0 || deleted != 1 || principals.revoked[0] != "u2" {
		t.Fatalf("tirik sessiya principal’i: %d %d %v %v", closed, deleted, err, principals.revoked)
	}
	principals.revoked = nil
	if closed, deleted, err := r.Reconcile(ctx, true); err != nil || closed != 1 || deleted != 3 {
		t.Fatalf("start: %d %d %v", closed, deleted, err)
	}
	var reason string
	f.DB.QueryRow(`SELECT close_reason FROM remote_sessions WHERE id = $1`, view.ID).Scan(&reason)
	if reason != "restart" {
		t.Fatal(reason)
	}
}

type fakePrincipals struct {
	list    []meshcentral.ListedPrincipal
	revoked []string
}

func (p *fakePrincipals) ListSessionPrincipals(context.Context) ([]meshcentral.ListedPrincipal, error) {
	return p.list, nil
}
func (p *fakePrincipals) Revoke(_ context.Context, id string) error {
	p.revoked = append(p.revoked, id)
	return nil
}

var _ = sql.ErrNoRows
