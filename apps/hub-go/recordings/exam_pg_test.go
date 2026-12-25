package recordings

import (
	"bytes"
	"errors"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
)

// enableExam f.device uchun device_recordings qatori (admin yoqqan holat).
func (f *fixture) enableExam(t *testing.T, enabledAt time.Time) {
	t.Helper()
	f.exec(t, `INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, $4, $5)`,
		f.device.ID, f.Org, f.Site, enabledAt, f.Admin)
}

// examDeclare darssiz (imtihon) e'lon: LessonID bo'sh.
func examDeclare(seq int64, start time.Time, duration time.Duration, body []byte) DeclareInput {
	return DeclareInput{Seq: seq, StartedAt: start, DurationMs: duration.Milliseconds(), Size: int64(len(body)), SHA256: sum(body)}
}

func TestExamDeclareAuthorization(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	// Yoqilmagan qurilma: darssiz segment rad etiladi.
	if _, err := f.svc.Declare(ctx, f.device, examDeclare(0, lessonStart.Add(10*time.Minute), time.Minute, webm)); code(err) != "scope_denied" {
		t.Fatalf("yoqilmagan: %v", err)
	}
	f.enableExam(t, lessonStart)
	id, err := f.svc.Declare(ctx, f.device, examDeclare(0, lessonStart.Add(10*time.Minute), time.Minute, webm))
	if err != nil || id == "" {
		t.Fatalf("e’lon: %q %v", id, err)
	}
	// lesson_id NULL bo‘lib saqlanadi.
	if n := f.count(t, `SELECT count(*) FROM lesson_recordings WHERE lesson_id IS NULL AND status = 'pending'`); n != 1 {
		t.Fatalf("darssiz qator: %d", n)
	}
	// Idempotent.
	if again, err := f.svc.Declare(ctx, f.device, examDeclare(0, lessonStart.Add(10*time.Minute), time.Minute, webm)); err != nil || again != id {
		t.Fatalf("takror: %q %v", again, err)
	}
	for name, c := range map[string]struct {
		in   DeclareInput
		want string
	}{
		"yoqilishdan oldin": {examDeclare(1, lessonStart.Add(-30*time.Second-time.Millisecond), time.Minute, webm), "scope_denied"},
		"soati 30 s orqada": {examDeclare(4, lessonStart.Add(-30*time.Second), time.Minute, webm), ""},
		"kelajak":           {examDeclare(2, clock, 30*time.Second+time.Millisecond, webm), "scope_denied"},
		"soati 30 s oldin":  {examDeclare(3, clock, 30*time.Second, webm), ""},
	} {
		if _, err := f.svc.Declare(ctx, f.device, c.in); code(err) != c.want || (c.want == "" && err != nil) {
			t.Errorf("%s: %v, kutilgan %s", name, err, c.want)
		}
	}
}

// exam qamrov — f.device; now — hub vaqti.
func (f *fixture) exam(t *testing.T, on bool, now time.Time) {
	t.Helper()
	f.svc.Now = func() time.Time { return now }
	if _, err := f.svc.SetExam(t.Context(), f.admin(), "corr", ExamInput{Scope: power.Scope{Kind: "devices", IDs: []string{f.device.ID}}, Enabled: on}); err != nil {
		t.Fatal(err)
	}
}

// Stop bosilganda ochiq bo‘lak va hali yuklanmagan navbat keyin keladi: istalgan (yopilgan ham) oynada boshlangani qabul qilinadi.
func TestExamPiecesArriveAfterTheWindowCloses(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	at := func(minute int) time.Time { return lessonStart.Add(time.Duration(minute) * time.Minute) }
	f.exam(t, true, at(0))
	f.exam(t, true, at(5)) // takroriy yoqish (kengroq qamrov) enabled_at ni surmaydi
	f.exam(t, false, at(10))
	f.exam(t, true, at(20))
	f.exam(t, false, at(30))
	f.svc.Now = func() time.Time { return clock }
	for i, c := range []struct {
		name  string
		start time.Time
		want  string
	}{
		{"takroriy yoqishdan oldingi navbat", at(1), ""},
		{"Stop paytida ochiq bo‘lak", at(10).Add(-time.Second), ""},
		{"Stop lahzasida", at(10), ""},
		{"Stopdan keyin boshlangan", at(10).Add(time.Millisecond), "scope_denied"},
		{"oynalar orasida", at(15), "scope_denied"},
		{"ikkinchi oyna", at(25), ""},
		{"ikkinchi Stopdan keyin", at(31), "scope_denied"},
	} {
		id, err := f.svc.Declare(ctx, f.device, examDeclare(int64(i), c.start, time.Minute, webm))
		if code(err) != c.want || (c.want == "" && err != nil) {
			t.Errorf("%s: %v, kutilgan %q", c.name, err, c.want)
			continue
		}
		if c.want == "" {
			if err := f.svc.Receive(ctx, f.device, id, int64(len(webm)), bytes.NewReader(webm)); err != nil {
				t.Errorf("%s: yuklash: %v", c.name, err)
			}
		}
	}
	// Saqlash muddatidan eski yopilgan oynalar o‘chadi, ochig‘i qoladi.
	f.exam(t, true, clock)
	if _, err := f.svc.Store.Purge(ctx, f.DB, at(20).Add(7*day), false); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM device_recordings WHERE enabled_at = $1`, at(0)); n != 0 {
		t.Fatalf("eski oyna qoldi: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM device_recordings`); n != 2 {
		t.Fatalf("yangi va ochiq oyna: %d", n)
	}
}

func TestExamOnOffOnWithinOneMillisecond(t *testing.T) {
	f := newFixture(t)
	for _, on := range []bool{true, false, true} {
		f.exam(t, on, clock)
	}
	if n := f.count(t, `SELECT count(*) FROM device_recordings WHERE disabled_at IS NULL`); n != 1 {
		t.Fatalf("ochiq oyna: %d", n)
	}
}

// Yozuv hubda o‘chiq bo‘lsa yoqish dars yozuvi kabi rad etiladi, o‘chirish esa doim mumkin.
func TestExamNeedsCaptureOnlyToEnable(t *testing.T) {
	f := newFixture(t)
	f.exam(t, true, clock)
	f.svc.Store.CaptureEnabled = false
	if _, err := f.svc.SetExam(t.Context(), f.admin(), "corr", ExamInput{Scope: power.Scope{Kind: "organization"}, Enabled: true}); code(err) != "capability_unavailable" {
		t.Fatalf("yoqish: %v", err)
	}
	f.exam(t, false, clock)
	if n := f.count(t, `SELECT count(*) FROM device_recordings WHERE disabled_at IS NULL`); n != 0 {
		t.Fatalf("o‘chirilmadi: %d", n)
	}
}

// Ikki admin birga bossa yoki kompyuter shu payt hisobdan chiqarilsa SetExam qatorni kutadi va commit’dan keyingi holatni ko‘radi.
func TestExamWaitsForConcurrentChanges(t *testing.T) {
	for name, c := range map[string]struct {
		query string
		open  int
	}{
		"boshqa admin yoqdi": {`WITH d AS (SELECT * FROM devices WHERE id = $1 FOR UPDATE)
			INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) SELECT id, organization_id, site_id, now(), id FROM d`, 1},
		"hisobdan chiqdi": {`UPDATE devices SET retired_at = now() WHERE id = $1`, 0},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			tx, err := f.DB.Begin()
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			if _, err := tx.Exec(c.query, f.device.ID); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() {
				_, err := f.svc.SetExam(t.Context(), f.admin(), "corr", ExamInput{Scope: power.Scope{Kind: "devices", IDs: []string{f.device.ID}}, Enabled: true})
				done <- err
			}()
			for f.count(t, `SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) == 0 {
				select {
				case err := <-done:
					t.Fatalf("kutmadi: %v", err)
				case <-time.After(10 * time.Millisecond):
				}
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			if err := <-done; err != nil {
				t.Fatalf("SetExam: %v", err)
			}
			if n := f.count(t, `SELECT count(*) FROM device_recordings WHERE disabled_at IS NULL`); n != c.open {
				t.Fatalf("ochiq oyna: %d", n)
			}
		})
	}
}

// Panel "yozilyapti" ni qurilma onlaynligidan emas, hubga kelgan oxirgi bo‘lakdan biladi.
func TestExamListState(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	hour := clock.Add(-time.Hour)
	states := map[string]string{}
	open := func(enabled time.Time, want string) string {
		id := f.Device(t, f.Room, &clock)
		f.exec(t, `INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, $4, $5)`, id, f.Org, f.Site, enabled, f.Admin)
		states[id] = want
		return id
	}
	open(hour, "silent")
	open(clock.Add(-examConfirm), "starting")
	f.piece(t, open(hour, "recording"), 0, clock.Add(-examConfirm-time.Minute), webm) // tugashi aynan chegarada
	f.piece(t, open(hour, "silent"), 0, clock.Add(-examConfirm-time.Minute-time.Millisecond), webm)
	f.piece(t, open(clock.Add(-examConfirm-time.Millisecond), "silent"), 0, clock.Add(-examConfirm-2*time.Millisecond), webm) // yoqilishdan oldingi bo‘lak isbot emas
	backlog := open(hour, "recording") // uzilishdan keyin kelayotgan zaxira
	f.piece(t, backlog, 0, hour.Add(time.Minute), webm)
	f.exec(t, `UPDATE lesson_recordings SET created_at = $2 WHERE device_id = $1`, backlog, clock.Add(-examConfirm))
	lesson := open(hour, "recording")
	f.exec(t, `INSERT INTO lesson_recordings (organization_id, site_id, lesson_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, $4, 0, $5, 10000, 5, $6, 'ready', $5)`, f.Org, f.Site, f.lesson, lesson, clock.Add(-time.Minute), sum(nil))
	pending := open(hour, "silent")
	f.exec(t, `INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 0, $4, 10000, 5, $5, 'pending', $4)`, f.Org, f.Site, pending, clock.Add(-time.Minute), sum(nil))
	retired := open(hour, "")
	f.exec(t, `UPDATE devices SET retired_at = $2 WHERE id = $1`, retired, clock)
	closed := open(hour, "")
	f.exec(t, `UPDATE device_recordings SET disabled_at = $2 WHERE device_id = $1`, closed, clock)
	delete(states, retired)
	delete(states, closed)
	list, err := f.svc.ExamRecordings(ctx, f.admin())
	if err != nil || len(list.Devices) != len(states) {
		t.Fatalf("%+v %v", list, err)
	}
	for _, d := range list.Devices {
		if d.State != states[d.DeviceID] {
			t.Errorf("%s: %q, kutilgan %q", d.DeviceID, d.State, states[d.DeviceID])
		}
	}
}

func TestExamToggleAndList(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	scope := power.Scope{Kind: "devices", IDs: []string{f.device.ID}}
	res, err := f.svc.SetExam(ctx, f.admin(), "corr", ExamInput{Scope: scope, Enabled: true})
	if err != nil || !res.Enabled || res.Devices != 1 {
		t.Fatalf("yoqish: %+v %v", res, err)
	}
	if n := f.count(t, `SELECT count(*) FROM device_recordings WHERE device_id = $1`, f.device.ID); n != 1 {
		t.Fatalf("qator: %d", n)
	}
	list, err := f.svc.ExamRecordings(ctx, f.admin())
	if err != nil || len(list.Devices) != 1 || list.Devices[0].DeviceID != f.device.ID || list.Devices[0].SiteID != f.Site {
		t.Fatalf("ro‘yxat: %+v %v", list, err)
	}
	off, err := f.svc.SetExam(ctx, f.admin(), "corr", ExamInput{Scope: scope, Enabled: false})
	if err != nil || off.Enabled {
		t.Fatalf("o‘chirish: %+v %v", off, err)
	}
	if n := f.count(t, `SELECT count(*) FROM device_recordings WHERE disabled_at = $1`, clock); n != 1 {
		t.Fatalf("oyna yopilmadi: %d", n)
	}
	if list, err := f.svc.ExamRecordings(ctx, f.admin()); err != nil || len(list.Devices) != 0 {
		t.Fatalf("yopilgan oyna ro‘yxatda: %+v %v", list, err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'recording.exam' AND result = 'succeeded'`); n != 2 {
		t.Fatalf("audit: %d", n)
	}
}

func TestExamToggleConfirmCount(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	other := f.Device(t, f.Room, &clock)
	scope := power.Scope{Kind: "devices", IDs: []string{f.device.ID, other}}
	if _, err := f.svc.SetExam(ctx, f.admin(), "corr", ExamInput{Scope: scope, Enabled: true}); code(err) != "confirmation_required" {
		t.Fatalf("tasdiqsiz: %v", err)
	}
	wrong := 1
	if _, err := f.svc.SetExam(ctx, f.admin(), "corr", ExamInput{Scope: scope, Enabled: true, Confirm: &wrong}); code(err) != "confirmation_required" {
		t.Fatalf("noto‘g‘ri son: %v", err)
	}
	right := 2
	res, err := f.svc.SetExam(ctx, f.admin(), "corr", ExamInput{Scope: scope, Enabled: true, Confirm: &right})
	if err != nil || res.Devices != 2 {
		t.Fatalf("tasdiq bilan: %+v %v", res, err)
	}
}

func TestExamToggleTeacherDenied(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	teacher := &access.Actor{UserID: f.Teacher, OrganizationID: f.Org, RoomIDs: []string{f.Room},
		Assignments: []access.Assignment{{Role: "teacher", OrganizationID: f.Org, SiteID: &f.Site}}}
	// power.Authorize rad etsa access.ErrDenied qaytadi (handler 403 scope_denied).
	if _, err := f.svc.SetExam(ctx, teacher, "corr", ExamInput{Scope: power.Scope{Kind: "devices", IDs: []string{f.device.ID}}, Enabled: true}); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("o‘qituvchi: %v", err)
	}
}

// Har yoqish–to‘xtatish alohida imtihon; birga yoqilganlari bitta imtihon. Dars bo‘lagi imtihon videosiga kirmaydi.
func TestExamsAreListedSeparately(t *testing.T) {
	f := newFixture(t)
	other := f.Device(t, f.Room, &clock)
	at := func(minute int) time.Time { return lessonStart.Add(time.Duration(minute) * time.Minute) }
	window := func(device string, from time.Time, to *time.Time) {
		f.exec(t, `INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, disabled_at, enabled_by) VALUES ($1, $2, $3, $4, $5, $6)`,
			device, f.Org, f.Site, from, to, f.Admin)
	}
	ten, twelve := at(10), at(12)
	window(f.device.ID, at(0), &ten)
	window(other, at(0), &twelve)
	window(f.device.ID, at(20), nil)
	window(other, at(20), nil) // videosi yo‘q
	f.piece(t, f.device.ID, 0, at(1), webm)
	f.piece(t, f.device.ID, 1, at(10), webm)
	f.piece(t, other, 0, at(2), webm)
	f.piece(t, f.device.ID, 4, at(20).Add(-20*time.Second), webm) // yoqilishidan sal oldin boshlangan: qabul qilingan, demak ko‘rinadi
	f.piece(t, f.device.ID, 2, at(21), webm)
	f.piece(t, f.device.ID, 3, at(25), webm)
	f.exec(t, `UPDATE lesson_recordings SET lesson_id = $1 WHERE seq = 3`, f.lesson)
	list, err := f.svc.ExamRecordings(t.Context(), f.admin())
	if err != nil || len(list.Exams) != 2 {
		t.Fatalf("%+v %v", list, err)
	}
	now, old := list.Exams[0], list.Exams[1]
	if !time.Time(now.StartedAt).Equal(at(20)) || now.EndedAt != nil || len(now.Devices) != 1 || !time.Time(now.Devices[0].From).Equal(at(20).Add(-20*time.Second)) || !time.Time(now.Devices[0].To).Before(at(25)) {
		t.Errorf("ketayotgan imtihon: %+v", now)
	}
	if !time.Time(old.StartedAt).Equal(at(0)) || old.EndedAt == nil || !time.Time(*old.EndedAt).Equal(twelve) || len(old.Devices) != 2 {
		t.Fatalf("tugagan imtihon: %+v", old)
	}
	for _, d := range old.Devices {
		if d.DeviceID == f.device.ID && (!time.Time(d.From).Equal(at(1)) || !time.Time(d.To).After(at(10))) {
			t.Errorf("oraliq: %+v", d)
		}
	}
}
