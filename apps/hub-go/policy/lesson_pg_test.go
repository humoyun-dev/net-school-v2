package policy

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

var clock = time.Date(2026, 12, 1, 9, 15, 0, 123_000_000, time.UTC)

type fixture struct {
	*testdb.Classroom
	svc    *Service
	lesson string
}

func (f *fixture) actor(id, role string, site *string) *access.Actor {
	return &access.Actor{UserID: id, OrganizationID: f.Org, Assignments: []access.Assignment{{Role: role, OrganizationID: f.Org, SiteID: site}}}
}

func newFixture(t *testing.T) *fixture {
	c := testdb.NewClassroom(t)
	f := &fixture{Classroom: c, svc: &Service{DB: c.DB, Now: func() time.Time { return clock }}}
	f.lesson = c.Lesson(t, c.Room, c.Teacher, clock)
	return f
}

func (f *fixture) teacher() *access.Actor {
	a := f.actor(f.Teacher, "teacher", &f.Site)
	a.RoomIDs = []string{f.Room}
	return a
}

func doc(mode string, patterns ...string) LessonDocument {
	if patterns == nil {
		patterns = []string{}
	}
	return LessonDocument{SchemaVersion: 1, Web: LessonWeb{Mode: mode, Patterns: patterns}}
}

func code(err error) string {
	var api *httpx.APIError
	if errors.As(err, &api) {
		return api.Code
	}
	return ""
}

func TestLessonPolicyVersions(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	status, v1, err := f.svc.PutLesson(ctx, f.teacher(), "c1", f.lesson, 0, doc("allowlist", "b.com"))
	if err != nil || status != http.StatusCreated || v1.Version != 1 || v1.Layer != "lesson" || *v1.LessonID != f.lesson || *v1.SiteID != f.Site {
		t.Fatalf("v1: %d %+v %v", status, v1, err)
	}
	// Mazmun bir xil: 200 va joriy versiya, yangi versiya ochilmaydi.
	status, same, err := f.svc.PutLesson(ctx, f.teacher(), "c2", f.lesson, 1, doc("allowlist", "b.com"))
	if err != nil || status != http.StatusOK || same.ID != v1.ID {
		t.Fatalf("takror: %d %+v %v", status, same, err)
	}
	// Eski If-Match: conflict.
	if _, _, err := f.svc.PutLesson(ctx, f.teacher(), "c3", f.lesson, 0, doc("off")); code(err) != "conflict" {
		t.Fatalf("eski If-Match: %v", err)
	}
	status, v2, err := f.svc.PutLesson(ctx, f.siteAdmin(), "c4", f.lesson, 1, doc("blocklist", "x.com"))
	if err != nil || status != http.StatusCreated || v2.Version != 2 {
		t.Fatalf("v2: %d %+v %v", status, v2, err)
	}
	got, err := f.svc.GetLesson(ctx, f.teacher(), "c5", f.lesson)
	if err != nil || got == nil || got.ID != v2.ID || got.ContentHash != doc("blocklist", "x.com").Hash() {
		t.Fatalf("joriy: %+v %v", got, err)
	}
	var n int
	f.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE action = 'policy.lesson_changed' AND target_type = 'policy_version'
		AND result = 'succeeded' AND site_id = $1 AND details @> jsonb_build_object('version', 2, 'lessonId', $2::text)`, f.Site, f.lesson).Scan(&n)
	if n != 1 {
		t.Fatalf("audit: %d", n)
	}
}

func (f *fixture) siteAdmin() *access.Actor {
	return f.actor(f.Classroom.SiteAdmin, "school_admin", &f.Site)
}

func TestLessonPolicyAccess(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	other := f.actor(f.OtherRoomTeacher, "teacher", &f.Site)
	other.RoomIDs = []string{f.OtherRoom}
	peer := f.actor(f.Peer, "teacher", &f.Site)
	peer.RoomIDs = []string{f.Room}
	student := f.actor(f.Student, "student", &f.Site)
	for name, a := range map[string]*access.Actor{"boshqa xona": other, "hamkasb": peer, "talaba": student} {
		if _, _, err := f.svc.PutLesson(ctx, a, "c-"+name, f.lesson, 0, doc("off")); !errors.Is(err, access.ErrDenied) {
			t.Errorf("%s PUT: %v", name, err)
		}
	}
	// Hamkasb o‘qiy oladi (lesson.read), lekin yoza olmaydi.
	if _, err := f.svc.GetLesson(ctx, peer, "c-peer-read", f.lesson); err != nil {
		t.Fatalf("hamkasb GET: %v", err)
	}
	// Noma’lum va yaroqsiz dars bir xil rad etiladi, audit’ga xom id yoziladi.
	for _, id := range []string{"00000000-0000-4000-8000-000000000000", "nope"} {
		if _, err := f.svc.GetLesson(ctx, f.teacher(), "c-missing", id); !errors.Is(err, access.ErrDenied) {
			t.Errorf("%s: %v", id, err)
		}
	}
	var n int
	f.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE correlation_id = 'c-missing' AND action = 'lesson.read' AND result = 'denied'
		AND target_type = 'lesson' AND target_id IN ('nope', '00000000-0000-4000-8000-000000000000') AND site_id IS NULL`).Scan(&n)
	if n != 2 {
		t.Fatalf("denied audit: %d", n)
	}
	// Tugagan darsning siyosati o‘zgarmaydi.
	if _, err := f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, clock); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.PutLesson(ctx, f.teacher(), "c-ended", f.lesson, 0, doc("off")); code(err) != "conflict" {
		t.Fatalf("tugagan dars: %v", err)
	}
}
