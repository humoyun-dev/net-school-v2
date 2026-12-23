package recordings

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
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
		"yoqilishdan oldin": {examDeclare(1, lessonStart.Add(-time.Second), time.Minute, webm), "scope_denied"},
		"kelajak":           {examDeclare(2, clock.Add(-time.Second), 2*time.Second, webm), "scope_denied"},
	} {
		if _, err := f.svc.Declare(ctx, f.device, c.in); code(err) != c.want {
			t.Errorf("%s: %v, kutilgan %s", name, err, c.want)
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
	if n := f.count(t, `SELECT count(*) FROM device_recordings`); n != 0 {
		t.Fatalf("o‘chmadi: %d", n)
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

func TestExamMerge(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg yo‘q: merge sinovi o‘tkazilmadi")
	}
	f := newFixture(t)
	ctx := t.Context()
	// ffmpeg bilan ikki haqiqiy MP4 bo‘lak yaratib, tayyor qator va fayl sifatida joylaymiz (darssiz).
	gen := func(seq int64, start time.Time) {
		tmp := filepath.Join(t.TempDir(), "seg.mp4")
		cmd := exec.Command("ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
			"-i", "testsrc=duration=0.2:size=128x96:rate=5", "-pix_fmt", "yuv420p", tmp)
		if err := cmd.Run(); err != nil {
			t.Skipf("ffmpeg testsrc ishlamadi: %v", err)
		}
		data, err := os.ReadFile(tmp)
		if err != nil {
			t.Fatal(err)
		}
		var id string
		if err := f.DB.QueryRow(`INSERT INTO lesson_recordings (organization_id, site_id, lesson_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
			VALUES ($1, $2, NULL, $3, $4, $5, 200, $6, $7, 'ready', $8) RETURNING id`,
			f.Org, f.Site, f.device.ID, seq, start, len(data), sum(data), clock).Scan(&id); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(f.dir, id), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	gen(0, lessonStart.Add(10*time.Minute))
	gen(1, lessonStart.Add(11*time.Minute))
	opened, err := f.svc.Merge(ctx, f.admin(), "corr", f.device.ID, lessonStart, clock)
	if err != nil {
		t.Fatalf("merge: %v", err)
	}
	defer os.Remove(opened.Path)
	if opened.Size == 0 {
		t.Fatal("bo‘sh mp4")
	}
	// Bo‘lak bo‘lmagan qurilma: 404.
	if _, err := f.svc.Merge(ctx, f.admin(), "corr", f.Device(t, f.Room, &clock), lessonStart, clock); code(err) != "not_found" {
		t.Fatalf("bo‘sh oraliq: %v", err)
	}
}
