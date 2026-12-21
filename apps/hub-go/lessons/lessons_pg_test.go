package lessons

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

var clock = time.Date(2026, 12, 1, 9, 15, 0, 123_000_000, time.UTC)

type fixture struct {
	*testdb.Classroom
	svc *Service
	now time.Time
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{Classroom: testdb.NewClassroom(t), now: clock}
	f.svc = &Service{DB: f.DB, Now: func() time.Time { return f.now }}
	return f
}

func (f *fixture) actor(id, role string, site *string, rooms ...string) *access.Actor {
	return &access.Actor{UserID: id, OrganizationID: f.Org, RoomIDs: rooms,
		Assignments: []access.Assignment{{Role: role, OrganizationID: f.Org, SiteID: site}}}
}
func (f *fixture) teacher() *access.Actor { return f.actor(f.Teacher, "teacher", &f.Site, f.Room) }
func (f *fixture) peer() *access.Actor    { return f.actor(f.Peer, "teacher", &f.Site, f.Room) }
func (f *fixture) admin() *access.Actor   { return f.actor(f.Admin, "school_admin", nil) }

func (f *fixture) count(t *testing.T, query string, args ...any) int {
	t.Helper()
	var n int
	if err := f.DB.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func code(err error) (string, string) {
	var api *httpx.APIError
	if errors.As(err, &api) {
		return api.Code, api.Message
	}
	return "", ""
}

func decode(t *testing.T, body json.RawMessage) Lesson {
	t.Helper()
	var l Lesson
	if err := json.Unmarshal(body, &l); err != nil {
		t.Fatal(err)
	}
	return l
}

func (f *fixture) start(t *testing.T, key string, in StartInput) Lesson {
	t.Helper()
	status, body, err := f.svc.Start(t.Context(), f.teacher(), "c-start", f.Room, key, in)
	if err != nil || status != 201 {
		t.Fatalf("start: %d %v", status, err)
	}
	return decode(t, body)
}

func TestStart(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	live := f.Device(t, f.Room, nil)
	retired := f.Device(t, f.Room, nil)
	f.DB.Exec(`UPDATE devices SET retired_at = $2 WHERE id = $1`, retired, clock)
	f.Device(t, f.OtherRoom, nil)

	title, minutes := "Informatika", 45
	in := StartInput{Title: &title, DurationMinutes: &minutes}
	status, body, err := f.svc.Start(ctx, f.teacher(), "c1", f.Room, "key-00000001", in)
	if err != nil || status != 201 {
		t.Fatalf("start: %d %v", status, err)
	}
	l := decode(t, body)
	if l.Status != "active" || l.RoomID != f.Room || l.SiteID != f.Site || l.TeacherUserID != f.Teacher || *l.Title != title ||
		l.EndedAt != nil || l.EndReason != nil || len(l.DeviceIDs) != 1 || l.DeviceIDs[0] != live ||
		time.Time(l.StartedAt) != clock.Truncate(time.Millisecond) || time.Time(l.ScheduledEndAt) != clock.Add(45*time.Minute).Truncate(time.Millisecond) {
		t.Fatalf("dars: %+v", l)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_devices WHERE lesson_id = $1 AND released_at IS NULL AND joined_at = $2`, l.ID, clock); n != 1 {
		t.Fatalf("a’zolar: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM events WHERE type = 'lesson.started' AND lesson_id = $1 AND at = $2
		AND data = jsonb_build_object('teacherUserId', $3::text, 'deviceIds', jsonb_build_array($4::text))`, l.ID, clock, f.Teacher, live); n != 1 {
		t.Fatalf("voqea: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE (topic = 'notify.rooms' AND payload = jsonb_build_object('roomIds', jsonb_build_array($1::text)))
		OR (topic = 'notify.devices' AND payload = jsonb_build_object('deviceIds', jsonb_build_array($2::text)))`, f.Room, live); n != 2 {
		t.Fatalf("outbox: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.start' AND result = 'succeeded' AND target_id = $1 AND actor_user_id = $2
		AND correlation_id = 'c1' AND details = '{"deviceCount": 1, "recordingAuthorized": false}'::jsonb`, l.ID, f.Teacher); n != 1 {
		t.Fatalf("audit: %d", n)
	}

	// Takror: bir xil kalit va tana saqlangan javobni qaytaradi; boshqa tana — conflict; boshqa kalit — xona band.
	status2, body2, err := f.svc.Start(ctx, f.teacher(), "c2", f.Room, "key-00000001", in)
	if err != nil || status2 != 201 || decode(t, body2).ID != l.ID {
		t.Fatalf("takror: %d %v", status2, err)
	}
	other := "Boshqa"
	if _, _, err := f.svc.Start(ctx, f.teacher(), "c3", f.Room, "key-00000001", StartInput{Title: &other, DurationMinutes: &minutes}); !errors.Is(err, idempotency.ErrConflict) {
		t.Fatalf("boshqa tana: %v", err)
	}
	if _, _, err := f.svc.Start(ctx, f.teacher(), "c4", f.Room, "key-00000002", in); true {
		if c, m := code(err); c != "conflict" || m != "Room already has an active lesson" {
			t.Fatalf("band xona: %v", err)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM lessons`); n != 1 {
		t.Fatalf("darslar: %d", n)
	}
	// O‘z xonasi bo‘lmagan o‘qituvchi rad etiladi, audit’ga yoziladi.
	if _, _, err := f.svc.Start(ctx, f.teacher(), "c5", f.OtherRoom, "key-00000003", StartInput{}); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("begona xona: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE correlation_id = 'c5' AND action = 'lesson.start' AND result = 'denied' AND target_type = 'room' AND target_id = $1 AND site_id = $2`, f.OtherRoom, f.Site); n != 1 {
		t.Fatalf("denied audit: %d", n)
	}
}

func TestStartRecording(t *testing.T) {
	f := newFixture(t)
	yes := true
	if _, _, err := f.svc.Start(t.Context(), f.teacher(), "c1", f.Room, "key-00000001", StartInput{RecordingAuthorized: &yes}); true {
		if c, m := code(err); c != "capability_unavailable" || m != "Recording is disabled" {
			t.Fatalf("o‘chiq yozuv: %v", err)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM lessons`); n != 0 {
		t.Fatalf("dars yaratildi: %d", n)
	}
	f.svc.RecordingEnabled = true
	l := f.start(t, "key-00000002", StartInput{RecordingAuthorized: &yes})
	if n := f.count(t, `SELECT count(*) FROM lessons WHERE id = $1 AND recording_authorized`, l.ID); n != 1 {
		t.Fatalf("recording_authorized: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.start' AND details @> '{"recordingAuthorized": true}'`); n != 1 {
		t.Fatalf("audit: %d", n)
	}
}

func TestActiveAndGet(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	if l, err := f.svc.Active(ctx, f.teacher(), "c0", f.Room); err != nil || l != nil {
		t.Fatalf("bo‘sh xona: %+v %v", l, err)
	}
	d := f.Device(t, f.Room, nil)
	l := f.start(t, "key-00000001", StartInput{})
	got, err := f.svc.Active(ctx, f.peer(), "c1", f.Room)
	if err != nil || got == nil || got.ID != l.ID || len(got.DeviceIDs) != 1 || got.DeviceIDs[0] != d {
		t.Fatalf("active: %+v %v", got, err)
	}
	if got, err := f.svc.Get(ctx, f.peer(), "c2", l.ID); err != nil || got.ID != l.ID {
		t.Fatalf("get: %+v %v", got, err)
	}
	other := f.actor(f.OtherRoomTeacher, "teacher", &f.Site, f.OtherRoom)
	for name, run := range map[string]func() error{
		"active/boshqa xona": func() error { _, err := f.svc.Active(ctx, other, "c3", f.Room); return err },
		"get/boshqa xona":    func() error { _, err := f.svc.Get(ctx, other, "c4", l.ID); return err },
		"get/yaroqsiz":       func() error { _, err := f.svc.Get(ctx, f.teacher(), "c5", "nope"); return err },
		"active/noma’lum": func() error {
			_, err := f.svc.Active(ctx, f.teacher(), "c6", "00000000-0000-4000-8000-000000000000")
			return err
		},
	} {
		if err := run(); !errors.Is(err, access.ErrDenied) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestEnd(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	d1, d2, d3 := f.Device(t, f.Room, nil), f.Device(t, f.Room, nil), f.Device(t, f.Room, nil)
	l := f.start(t, "key-00000001", StartInput{})
	var cmd string
	f.DB.QueryRow(`INSERT INTO commands (organization_id, site_id, lesson_id, issued_by, type, payload, issued_at, expires_at)
		VALUES ($1, $2, $3, $4, 'overlay.lock', '{}', $5, $6) RETURNING id`, f.Org, f.Site, l.ID, f.Teacher, clock, clock.Add(time.Minute)).Scan(&cmd)
	for d, status := range map[string]string{d1: "pending", d2: "sent", d3: "succeeded"} {
		if _, err := f.DB.Exec(`INSERT INTO command_targets (command_id, device_id, organization_id, status, updated_at) VALUES ($1, $2, $3, $4, $5)`, cmd, d, f.Org, status, clock); err != nil {
			t.Fatal(err)
		}
	}
	var help, session string
	f.DB.QueryRow(`INSERT INTO help_requests (organization_id, site_id, room_id, lesson_id, device_id, raised_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
		f.Org, f.Site, f.Room, l.ID, d1, clock).Scan(&help)
	f.DB.QueryRow(`INSERT INTO remote_sessions (organization_id, site_id, room_id, lesson_id, device_id, actor_user_id, mode, status, opened_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, 'view', 'active', $7, $8) RETURNING id`, f.Org, f.Site, f.Room, l.ID, d2, f.Teacher, clock, clock.Add(time.Hour)).Scan(&session)
	f.DB.Exec(`INSERT INTO control_leases (device_id, organization_id, session_id, fencing, acquired_at, expires_at) VALUES ($1, $2, $3, 1, $4, $5)`, d2, f.Org, session, clock, clock.Add(time.Hour))
	showID := "11111111-1111-4111-8111-111111111111"
	f.DB.Exec(`UPDATE lessons SET show_id = $2, show_seen_at = $3 WHERE id = $1`, l.ID, showID, clock)

	f.now = clock.Add(80 * time.Second)
	yes := true
	if _, _, err := f.svc.End(ctx, f.peer(), "c-peer", l.ID, "end-key-0001", &yes); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("hamkasb: %v", err)
	}
	status, body, err := f.svc.End(ctx, f.teacher(), "c-end", l.ID, "end-key-0001", &yes)
	if err != nil || status != 200 {
		t.Fatalf("end: %d %v", status, err)
	}
	ended := decode(t, body)
	if ended.Status != "ended" || *ended.EndReason != "teacher" || time.Time(*ended.EndedAt) != f.now.Truncate(time.Millisecond) || len(ended.DeviceIDs) != 3 {
		t.Fatalf("tugagan dars: %+v", ended)
	}
	if n := f.count(t, `SELECT count(*) FROM command_targets WHERE command_id = $1 AND (device_id = $2 AND status = 'succeeded' OR device_id <> $2 AND status = 'cancelled' AND finished_at = $3)`, cmd, d3, f.now); n != 3 {
		t.Fatalf("nishonlar: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM help_requests WHERE id = $1 AND clear_reason = 'lesson_ended' AND cleared_by = $2 AND cleared_at = $3`, help, f.Teacher, f.now); n != 1 {
		t.Fatalf("yordam: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM remote_sessions WHERE id = $1 AND status = 'closed' AND close_reason = 'lesson_ended' AND closed_by = $2`, session, f.Teacher); n != 1 {
		t.Fatalf("sessiya: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM control_leases`); n != 0 {
		t.Fatalf("lease: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'media.close' AND payload = jsonb_build_object('roomName', $1::text)`, showID); n != 1 {
		t.Fatalf("media.close: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'remote.revoke' AND payload = jsonb_build_object('sessionId', $1::text)`, session); n != 1 {
		t.Fatalf("remote.revoke: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM events WHERE lesson_id = $1 AND (
		type = 'lesson.ended' AND data = '{"reason": "teacher", "cancelledTargets": 2}'::jsonb OR
		type = 'help_request.cleared' AND data = jsonb_build_object('helpRequestId', $2::text, 'deviceId', $3::text, 'reason', 'lesson_ended') OR
		type = 'remote_session.closed' AND data = jsonb_build_object('sessionId', $4::text, 'deviceId', $5::text, 'mode', 'view', 'reason', 'lesson_ended'))`, l.ID, help, d1, session, d2); n != 3 {
		t.Fatalf("voqealar: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'remote_session.close' AND target_id = $1 AND correlation_id = 'c-end'`, session); n != 1 {
		t.Fatalf("sessiya audit: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.end' AND correlation_id = 'c-end'
		AND details = '{"reason": "teacher", "cancelledTargets": 2, "restartInMinutes": 1}'::jsonb`); n != 1 {
		t.Fatalf("end audit: %d", n)
	}
	// restart=true: 1 daqiqadan keyin reboot va qurilmalarga ogohlantirish.
	if n := f.count(t, `SELECT count(*) FROM power_actions WHERE lesson_id = $1 AND type = 'reboot' AND status = 'scheduled' AND run_at = $2
		AND requested_by = $3 AND site_ids = ARRAY[$4]::uuid[] AND jsonb_array_length(scope->'deviceIds') = 3 AND scope->>'kind' = 'devices'`, l.ID, f.now.Add(time.Minute), f.Teacher, f.Site); n != 1 {
		t.Fatalf("reboot: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM commands c JOIN command_targets t ON t.command_id = c.id WHERE c.lesson_id = $1 AND c.type = 'message.show' AND t.status = 'pending'
		AND c.expires_at = $2 AND c.payload->>'text' = 'Dars tugadi. Ishingizni saqlang: kompyuter 1 daqiqadan keyin qayta yuklanadi.'`, l.ID, f.now.Add(time.Minute)); n != 3 {
		t.Fatalf("ogohlantirish: %d", n)
	}
	// Takror: saqlangan javob; yangi kalit: dars allaqachon tugagan.
	if s, b, err := f.svc.End(ctx, f.teacher(), "c-replay", l.ID, "end-key-0001", &yes); err != nil || s != 200 || decode(t, b).ID != l.ID {
		t.Fatalf("takror: %d %v", s, err)
	}
	if n := f.count(t, `SELECT count(*) FROM power_actions`); n != 1 {
		t.Fatalf("takrorda reboot: %d", n)
	}
	if _, _, err := f.svc.End(ctx, f.teacher(), "c-again", l.ID, "end-key-0002", nil); true {
		if c, m := code(err); c != "conflict" || m != "Lesson has already ended" {
			t.Fatalf("ikkinchi end: %v", err)
		}
	}
}

func TestEndByAdminAndTimeout(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.Device(t, f.Room, nil)
	l := f.start(t, "key-00000001", StartInput{})
	status, body, err := f.svc.End(ctx, f.admin(), "c1", l.ID, "end-key-0001", nil)
	if err != nil || status != 200 || *decode(t, body).EndReason != "admin" {
		t.Fatalf("admin end: %d %v %s", status, err, body)
	}
	if n := f.count(t, `SELECT count(*) FROM power_actions`); n != 0 {
		t.Fatalf("restartsiz reboot: %d", n)
	}
	// Muddat tugab yopilgan dars: 10 daqiqadan keyin qayta yuklash; juda kech topilgani qayta yuklanmaydi.
	for _, c := range []struct {
		late  time.Duration
		delay int
	}{{2 * time.Minute, 10}, {6 * time.Minute, 0}} {
		l := f.start(t, "key-"+c.late.String(), StartInput{})
		f.now = clock.Add(90*time.Minute + c.late)
		tx, err := f.DB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.svc.EndLesson(ctx, tx, l.ID, "timeout", nil, "c-timeout", false); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		want := 0
		if c.delay > 0 {
			want = 1
		}
		if n := f.count(t, `SELECT count(*) FROM power_actions WHERE lesson_id = $1 AND run_at = $2`, l.ID, f.now.Add(time.Duration(c.delay)*time.Minute)); n != want {
			t.Fatalf("timeout %v: %d", c.late, n)
		}
		f.now = f.now.Add(time.Hour)
	}
}

func TestRestart(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.Device(t, f.Room, nil)
	f.Device(t, f.Room, nil)
	l := f.start(t, "key-00000001", StartInput{})
	yes := true
	f.now = clock.Add(time.Minute)
	if _, _, err := f.svc.End(ctx, f.teacher(), "c-end", l.ID, "end-key-0001", &yes); err != nil {
		t.Fatal(err)
	}
	room := func(a *access.Actor) *Restart {
		t.Helper()
		r, err := f.svc.RoomRestart(ctx, a, "c-room", f.Room)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := room(f.teacher()); r == nil || r.LessonID != l.ID || r.DeviceCount != 2 || !r.CanManage || time.Time(r.RunAt) != f.now.Add(time.Minute) {
		t.Fatalf("egasi: %+v", r)
	}
	if r := room(f.peer()); r == nil || r.CanManage {
		t.Fatalf("hamkasb: %+v", r)
	}
	if _, _, err := f.svc.RestartNow(ctx, f.peer(), "c-peer", l.ID, "now-key-0001"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("hamkasb now: %v", err)
	}
	if err := f.svc.RestartCancel(ctx, f.peer(), "c-peer", l.ID); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("hamkasb cancel: %v", err)
	}
	// Allaqachon 1 daqiqa ichida: "hozir" qayta ogohlantirmaydi va kechiktirmaydi.
	warnings := func() int {
		return f.count(t, `SELECT count(*) FROM commands WHERE lesson_id = $1 AND type = 'message.show'`, l.ID)
	}
	if s, _, err := f.svc.RestartNow(ctx, f.teacher(), "c-now1", l.ID, "now-key-0001"); err != nil || s != 200 || warnings() != 1 {
		t.Fatalf("now (1 daqiqa): %d %v warnings=%d", s, err, warnings())
	}
	// 10 daqiqaga surilgan bo‘lsa 1 daqiqaga olinadi, eski ogohlantirish qaytariladi, yangisi yoziladi.
	f.DB.Exec(`UPDATE power_actions SET run_at = $1 WHERE lesson_id = $2`, f.now.Add(10*time.Minute), l.ID)
	s, body, err := f.svc.RestartNow(ctx, f.teacher(), "c-now2", l.ID, "now-key-0002")
	if err != nil || s != 200 || warnings() != 2 {
		t.Fatalf("now: %d %v warnings=%d", s, err, warnings())
	}
	var out struct{ Restart Restart }
	json.Unmarshal(body, &out)
	if out.Restart.LessonID != l.ID || !out.Restart.CanManage || time.Time(out.Restart.RunAt) != f.now.Add(time.Minute) || out.Restart.DeviceCount != 2 {
		t.Fatalf("now javobi: %s", body)
	}
	if n := f.count(t, `SELECT count(*) FROM command_targets t JOIN commands c ON c.id = t.command_id WHERE c.lesson_id = $1 AND c.type = 'message.show' AND t.status = 'cancelled'`, l.ID); n != 2 {
		t.Fatalf("qaytarilgan ogohlantirish: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.restart' AND details = '{"deviceCount": 2}'::jsonb AND correlation_id = 'c-now2'`); n != 1 {
		t.Fatalf("restart audit: %d", n)
	}
	if err := f.svc.RestartCancel(ctx, f.teacher(), "c-cancel", l.ID); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM power_actions WHERE lesson_id = $1 AND status = 'cancelled' AND completed_at = $2`, l.ID, f.now); n != 1 {
		t.Fatalf("bekor qilindi: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM command_targets t JOIN commands c ON c.id = t.command_id WHERE c.lesson_id = $1 AND t.status = 'pending'`, l.ID); n != 0 {
		t.Fatalf("ogohlantirish qoldi: %d", n)
	}
	if err := f.svc.RestartCancel(ctx, f.teacher(), "c-cancel2", l.ID); true {
		if c, m := code(err); c != "conflict" || m != "No pending restart" {
			t.Fatalf("ikkinchi cancel: %v", err)
		}
	}
	if r := room(f.teacher()); r != nil {
		t.Fatalf("bekor qilingandan keyin: %+v", r)
	}
}

// Yangi dars shu xonaning kutilayotgan qayta yuklashini bekor qiladi va ogohlantirishni qaytaradi.
func TestStartCancelsRestart(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.Device(t, f.Room, nil)
	l := f.start(t, "key-00000001", StartInput{})
	yes := true
	if _, _, err := f.svc.End(ctx, f.teacher(), "c-end", l.ID, "end-key-0001", &yes); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(10 * time.Second)
	second := f.start(t, "key-00000002", StartInput{})
	if n := f.count(t, `SELECT count(*) FROM power_actions WHERE lesson_id = $1 AND status = 'cancelled' AND completed_at = $2`, l.ID, f.now); n != 1 {
		t.Fatalf("reboot bekor qilinmadi: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM command_targets t JOIN commands c ON c.id = t.command_id WHERE c.lesson_id = $1 AND t.status = 'cancelled'`, l.ID); n != 1 {
		t.Fatalf("ogohlantirish qaytarilmadi: %d", n)
	}
	if second.ID == l.ID {
		t.Fatal("yangi dars kerak")
	}
}
