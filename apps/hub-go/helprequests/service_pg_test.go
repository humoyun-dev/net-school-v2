package helprequests

import (
	"errors"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

var clock = time.Date(2026, 12, 1, 9, 15, 0, 123_000_000, time.UTC)

type fixture struct {
	*testdb.Classroom
	svc    *Service
	device deviceauth.Device
	lesson string
}

func newFixture(t *testing.T) *fixture {
	c := testdb.NewClassroom(t)
	id := c.Device(t, c.Room, &clock)
	f := &fixture{Classroom: c, svc: &Service{DB: c.DB, Now: func() time.Time { return clock }},
		device: deviceauth.Device{ID: id, OrganizationID: c.Org, SiteID: c.Site}}
	f.lesson = c.Lesson(t, c.Room, c.Teacher, clock)
	return f
}

func (f *fixture) teacher(id string) *access.Actor {
	return &access.Actor{UserID: id, OrganizationID: f.Org, RoomIDs: []string{f.Room},
		Assignments: []access.Assignment{{Role: "teacher", OrganizationID: f.Org, SiteID: &f.Site}}}
}

func code(err error) string {
	var api *httpx.APIError
	if errors.As(err, &api) {
		return api.Code
	}
	return ""
}

func (f *fixture) count(t *testing.T, query string, args ...any) (n int) {
	t.Helper()
	if err := f.DB.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestRaiseIsIdempotentAndWritesOneEvent(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	first, err := f.svc.Raise(ctx, f.device)
	if err != nil || first.LessonID != f.lesson || first.DeviceID != f.device.ID || first.ClearedAt != nil || first.ClearReason != nil {
		t.Fatalf("birinchi: %+v %v", first, err)
	}
	again, err := f.svc.Raise(ctx, f.device)
	if err != nil || again.ID != first.ID {
		t.Fatalf("takror: %+v %v", again, err)
	}
	if n := f.count(t, `SELECT count(*) FROM events WHERE type = 'help_request.raised' AND data @> jsonb_build_object('helpRequestId', $1::text)`, first.ID); n != 1 {
		t.Fatalf("voqea: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'notify.rooms'`); n != 1 {
		t.Fatalf("uyg‘otish: %d", n)
	}
}

func TestRaiseRefusedOutsideAnActiveLesson(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	outside := deviceauth.Device{ID: f.Device(t, f.OtherRoom, &clock), OrganizationID: f.Org, SiteID: f.Site}
	if _, err := f.svc.Raise(ctx, outside); code(err) != "conflict" {
		t.Fatalf("darssiz qurilma: %v", err)
	}
	f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, clock)
	f.DB.Exec(`UPDATE lesson_devices SET released_at = $1`, clock)
	if _, err := f.svc.Raise(ctx, f.device); code(err) != "conflict" {
		t.Fatalf("tugagan dars: %v", err)
	}
	// Dars tugagan, lekin a’zolik hali ochiq: so‘rov yozilmaydi.
	f.DB.Exec(`UPDATE lesson_devices SET released_at = NULL`)
	if _, err := f.svc.Raise(ctx, f.device); code(err) != "conflict" {
		t.Fatalf("tugagan dars, ochiq a’zolik: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM help_requests`); n != 0 {
		t.Fatalf("yozilgan: %d", n)
	}
}

func TestWithdrawAndClear(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	if err := f.svc.Withdraw(ctx, f.device); err != nil { // so‘rov yo‘q: no-op
		t.Fatal(err)
	}
	hand, _ := f.svc.Raise(ctx, f.device)
	if err := f.svc.Withdraw(ctx, f.device); err != nil {
		t.Fatal(err)
	}
	var reason string
	var by *string
	f.DB.QueryRow(`SELECT clear_reason, cleared_by::text FROM help_requests WHERE id = $1`, hand.ID).Scan(&reason, &by)
	if reason != "device" || by != nil {
		t.Fatalf("qaytarib olindi: %s %v", reason, by)
	}
	// Teacher yopadi; takror yopish o‘zgartirmaydi va voqea qo‘shmaydi.
	hand, _ = f.svc.Raise(ctx, f.device)
	teacher := f.teacher(f.Teacher)
	for range 2 {
		if err := f.svc.Clear(ctx, teacher, "c1", hand.ID); err != nil {
			t.Fatal(err)
		}
	}
	f.DB.QueryRow(`SELECT clear_reason, cleared_by::text FROM help_requests WHERE id = $1`, hand.ID).Scan(&reason, &by)
	if reason != "teacher" || by == nil || *by != f.Teacher {
		t.Fatalf("yopildi: %s %v", reason, by)
	}
	if n := f.count(t, `SELECT count(*) FROM events WHERE type = 'help_request.cleared' AND data @> jsonb_build_object('helpRequestId', $1::text, 'reason', 'teacher')`, hand.ID); n != 1 {
		t.Fatalf("yopish voqeasi: %d", n)
	}
}

func TestClearIsDeniedAndAuditedForOthers(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	hand, _ := f.svc.Raise(ctx, f.device)
	other := f.teacher(f.OtherRoomTeacher)
	other.RoomIDs = []string{f.OtherRoom}
	for name, id := range map[string]string{"boshqa xona": hand.ID, "noma’lum": "00000000-0000-4000-8000-000000000000", "yaroqsiz": "nope"} {
		if err := f.svc.Clear(ctx, other, "c-"+name, id); !errors.Is(err, access.ErrDenied) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'help.clear' AND result = 'denied' AND target_type = 'help_request'`); n != 3 {
		t.Fatalf("denied audit: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM help_requests WHERE cleared_at IS NULL`); n != 1 {
		t.Fatalf("ochiq: %d", n)
	}
}
