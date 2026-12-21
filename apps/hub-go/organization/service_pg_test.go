package organization

import (
	"database/sql"
	"errors"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

type fixture struct {
	db                   *sql.DB
	svc                  *Service
	org, site, otherSite string
	admin, siteAdmin     *access.Actor
	teacherID, studentID string
}

func mustScan(t *testing.T, db *sql.DB, query string, args ...any) string {
	t.Helper()
	var id string
	if err := db.QueryRow(query, args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	db := testdb.New(t)
	f := &fixture{db: db, svc: &Service{DB: db}}
	f.org = mustScan(t, db, `INSERT INTO organizations (name) VALUES ('Maktab') RETURNING id`)
	f.site = mustScan(t, db, `INSERT INTO sites (organization_id, name) VALUES ($1, 'A bino') RETURNING id`, f.org)
	f.otherSite = mustScan(t, db, `INSERT INTO sites (organization_id, name) VALUES ($1, 'B bino') RETURNING id`, f.org)
	user := func(name, role string, siteID *string) string {
		id := mustScan(t, db, `INSERT INTO users (organization_id, username, display_name, password_hash) VALUES ($1, $2, $2, 'x') RETURNING id`, f.org, name)
		if _, err := db.Exec(`INSERT INTO role_assignments (organization_id, user_id, role, site_id) VALUES ($1, $2, $3, $4)`, f.org, id, role, siteID); err != nil {
			t.Fatal(err)
		}
		return id
	}
	actor := func(id, role string, siteID *string) *access.Actor {
		return &access.Actor{UserID: id, OrganizationID: f.org, Assignments: []access.Assignment{{Role: role, OrganizationID: f.org, SiteID: siteID}}}
	}
	f.admin = actor(user("admin", access.RoleSchoolAdmin, nil), access.RoleSchoolAdmin, nil)
	f.siteAdmin = actor(user("site-admin", access.RoleSchoolAdmin, &f.site), access.RoleSchoolAdmin, &f.site)
	f.teacherID = user("teacher", access.RoleTeacher, &f.site)
	f.studentID = user("student", access.RoleStudent, &f.site)
	return f
}

func (f *fixture) denied(t *testing.T, action, corr, targetID string) {
	t.Helper()
	var n int
	f.db.QueryRow(`SELECT count(*) FROM audit_events WHERE correlation_id = $1 AND action = $2 AND result = 'denied' AND target_id = $3`, corr, action, targetID).Scan(&n)
	if n != 1 {
		t.Fatalf("%s %s denied audit: %d", corr, action, n)
	}
}

func apiCode(err error) (code, reason string) {
	var api *httpx.APIError
	if errors.As(err, &api) {
		return api.Code, api.Reason
	}
	return "", ""
}

func TestSitesCreateRenameAudit(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	site, err := f.svc.CreateSite(ctx, f.admin, "c-create", "C bino")
	if err != nil || site.Name != "C bino" || site.MeshDomainID != nil {
		t.Fatalf("%+v %v", site, err)
	}
	var n int
	f.db.QueryRow(`SELECT count(*) FROM audit_events WHERE correlation_id = 'c-create' AND action = 'site.create' AND result = 'succeeded' AND site_id = $1 AND target_id = $1::text AND details = '{}'::jsonb`, site.ID).Scan(&n)
	if n != 1 {
		t.Fatalf("site.create audit: %d", n)
	}
	if _, err := f.svc.CreateSite(ctx, f.admin, "c-dup", "C bino"); true {
		if code, reason := apiCode(err); code != "conflict" || reason != "name_taken" {
			t.Fatalf("nomdosh sayt: %v", err)
		}
	}
	if _, err := f.svc.CreateSite(ctx, f.siteAdmin, "c-deny", "D bino"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("site admin sayt yarata olmaydi: %v", err)
	}
	f.denied(t, "site.create", "c-deny", "D bino")
	renamed, err := f.svc.RenameSite(ctx, f.siteAdmin, "c-rename", f.site, "A bino 2")
	if err == nil || !errors.Is(err, access.ErrDenied) {
		t.Fatalf("site.update faqat org admin: %v %v", renamed, err)
	}
	if renamed, err = f.svc.RenameSite(ctx, f.admin, "c-rename2", f.site, "A bino 2"); err != nil || renamed.Name != "A bino 2" {
		t.Fatalf("%+v %v", renamed, err)
	}
	if _, err := f.svc.RenameSite(ctx, f.admin, "c-rename3", "not-a-uuid", "x"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("yaroqsiz id: %v", err)
	}
	f.denied(t, "site.update", "c-rename3", "not-a-uuid")
}

func TestRoomsScopeConflictAndTeachers(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	room, err := f.svc.CreateRoom(ctx, f.siteAdmin, "r-create", f.site, "101")
	if err != nil || room.SiteID != f.site {
		t.Fatalf("%+v %v", room, err)
	}
	if _, err := f.svc.CreateRoom(ctx, f.siteAdmin, "r-dup", f.site, "101"); func() bool { c, r := apiCode(err); return c != "conflict" || r != "name_taken" }() {
		t.Fatalf("nomdosh xona: %v", err)
	}
	if _, err := f.svc.CreateRoom(ctx, f.siteAdmin, "r-other", f.otherSite, "x"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("begona bino: %v", err)
	}
	// Admin bo‘lmagan (o‘qituvchi) biriktira olmaydi: 403 va audit.
	teacher := &access.Actor{UserID: f.teacherID, OrganizationID: f.org, RoomIDs: []string{room.ID},
		Assignments: []access.Assignment{{Role: access.RoleTeacher, OrganizationID: f.org, SiteID: &f.site}}}
	if err := f.svc.SetTeacher(ctx, teacher, "t-deny", room.ID, f.teacherID, true); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("teacher biriktira olmaydi: %v", err)
	}
	f.denied(t, "room.assign_teacher", "t-deny", room.ID)

	if err := f.svc.SetTeacher(ctx, f.siteAdmin, "t-assign", room.ID, f.studentID, true); func() bool { c, r := apiCode(err); return c != "conflict" || r != "not_a_teacher" }() {
		t.Fatalf("o‘quvchi teacher emas: %v", err)
	}
	// Yaroqsiz UUID ikkala yo‘nalishda ham 409; yaroqli lekin begona UUID faqat biriktirishda 409, olib tashlash xatosiz (Nest).
	for _, c := range []struct {
		id       string
		assigned bool
	}{{"garbage", false}, {"garbage", true}, {"00000000-0000-4000-8000-000000000000", true}} {
		if err := f.svc.SetTeacher(ctx, f.siteAdmin, "t-bad", room.ID, c.id, c.assigned); func() bool { c, r := apiCode(err); return c != "conflict" || r != "not_a_teacher" }() {
			t.Fatalf("%+v: %v", c, err)
		}
	}
	if err := f.svc.SetTeacher(ctx, f.siteAdmin, "t-noop", room.ID, "00000000-0000-4000-8000-000000000000", false); err != nil {
		t.Fatalf("begona UUID ni olib tashlash: %v", err)
	}
	if err := f.svc.SetTeacher(ctx, f.siteAdmin, "t-ok", room.ID, f.teacherID, true); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.SetTeacher(ctx, f.siteAdmin, "t-ok-again", room.ID, f.teacherID, true); err != nil {
		t.Fatalf("takroriy biriktirish xatosiz: %v", err)
	}
	list, err := f.svc.ListTeachers(ctx, f.siteAdmin, "t-list", room.ID)
	if err != nil || len(list) != 1 || list[0].UserID != f.teacherID {
		t.Fatalf("%+v %v", list, err)
	}
	var details string
	f.db.QueryRow(`SELECT details::text FROM audit_events WHERE correlation_id = 't-ok' AND action = 'room.assign_teacher'`).Scan(&details)
	if details != `{"userId": "`+f.teacherID+`"}` {
		t.Fatalf("audit details: %s", details)
	}
	if err := f.svc.SetTeacher(ctx, f.siteAdmin, "t-remove", room.ID, f.teacherID, false); err != nil {
		t.Fatal(err)
	}
	var unassigned int
	f.db.QueryRow(`SELECT count(*) FROM audit_events WHERE correlation_id = 't-remove' AND action = 'room.unassign_teacher'`).Scan(&unassigned)
	if unassigned != 1 {
		t.Fatalf("unassign audit: %d", unassigned)
	}
	// Rad etilgan 409 audit qoldirmaydi (tranzaksiya qaytariladi).
	var stray int
	f.db.QueryRow(`SELECT count(*) FROM audit_events WHERE correlation_id IN ('t-assign', 't-bad')`).Scan(&stray)
	if stray != 0 {
		t.Fatalf("409 audit yozmasligi kerak: %d", stray)
	}
}

func TestListRoomsVisibility(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	a, _ := f.svc.CreateRoom(ctx, f.siteAdmin, "c1", f.site, "202")
	b, _ := f.svc.CreateRoom(ctx, f.siteAdmin, "c2", f.site, "101")
	rooms, err := f.svc.ListRooms(ctx, f.siteAdmin, "l1", f.site)
	if err != nil || len(rooms) != 2 || rooms[0].ID != b.ID || rooms[1].ID != a.ID {
		t.Fatalf("nom bo‘yicha tartib: %+v %v", rooms, err)
	}
	student := &access.Actor{UserID: f.studentID, OrganizationID: f.org,
		Assignments: []access.Assignment{{Role: access.RoleStudent, OrganizationID: f.org, SiteID: &f.site}}}
	if _, err := f.svc.ListRooms(ctx, student, "l2", f.site); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("o‘quvchi: %v", err)
	}
	// Audit’da nishon: yo‘ldagi xom siteId, site_id: topilgan sayt.
	var siteID string
	f.db.QueryRow(`SELECT site_id FROM audit_events WHERE correlation_id = 'l2' AND action = 'room.read'`).Scan(&siteID)
	if siteID != f.site {
		t.Fatalf("audit site_id: %s", siteID)
	}
	if _, err := f.svc.ListRooms(ctx, f.admin, "l3", "00000000-0000-4000-8000-000000000000"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("noma’lum sayt: %v", err)
	}
	empty, err := f.svc.ListRooms(ctx, f.admin, "l4", f.otherSite)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("bo‘sh sayt bo‘sh massiv: %#v %v", empty, err)
	}
}
