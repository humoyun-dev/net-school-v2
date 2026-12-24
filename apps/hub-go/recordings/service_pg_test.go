package recordings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testbody"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// Dars 09:00–10:30, hozir 10:00.
var (
	lessonStart = time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	clock       = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
)

type fixture struct {
	*testdb.Classroom
	svc    *Service
	dir    string
	device deviceauth.Device
	lesson string
}

func newFixture(t *testing.T) *fixture {
	c := testdb.NewClassroom(t)
	dir := t.TempDir()
	f := &fixture{Classroom: c, dir: dir}
	f.svc = &Service{DB: c.DB, Now: func() time.Time { return clock },
		Store: &Store{Dir: dir, RetentionDays: 7, QuotaBytes: 1 << 20, MaxSegmentBytes: 1000, CaptureEnabled: true}, MergeDir: filepath.Join(t.TempDir(), "merge")}
	f.device = deviceauth.Device{ID: c.Device(t, c.Room, &clock), OrganizationID: c.Org, SiteID: c.Site}
	f.lesson = c.Lesson(t, c.Room, c.Teacher, lessonStart)
	f.exec(t, `UPDATE lessons SET recording_authorized = true, title = 'Algebra' WHERE id = $1`, f.lesson)
	f.exec(t, `INSERT INTO lesson_recording_grants (organization_id, site_id, lesson_id, device_id, starts_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
		c.Org, c.Site, f.lesson, f.device.ID, lessonStart, lessonStart.Add(90*time.Minute))
	return f
}

func (f *fixture) exec(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := f.DB.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) count(t *testing.T, query string, args ...any) (n int) {
	t.Helper()
	if err := f.DB.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (f *fixture) admin() *access.Actor {
	return &access.Actor{UserID: f.Admin, OrganizationID: f.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: f.Org}}}
}

func code(err error) string {
	var api *httpx.APIError
	if errors.As(err, &api) {
		return api.Code
	}
	return ""
}

func sum(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func (f *fixture) declare(body []byte, seq int64, start time.Time, duration time.Duration) DeclareInput {
	return DeclareInput{LessonID: f.lesson, Seq: seq, StartedAt: start, DurationMs: duration.Milliseconds(), Size: int64(len(body)), SHA256: sum(body)}
}

var webm = append([]byte{0x1a, 0x45, 0xdf, 0xa3}, bytes.Repeat([]byte{1}, 100)...)

func mp4() []byte {
	return append([]byte{0, 0, 0, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}, bytes.Repeat([]byte{2}, 100)...)
}

func TestDeclareIsIdempotentAndWindowed(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	start := lessonStart.Add(10 * time.Minute)
	in := f.declare(webm, 0, start, time.Minute)
	id, err := f.svc.Declare(ctx, f.device, in)
	if err != nil || id == "" {
		t.Fatalf("e’lon: %q %v", id, err)
	}
	if again, err := f.svc.Declare(ctx, f.device, in); err != nil || again != id {
		t.Fatalf("takror: %q %v", again, err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_recordings WHERE status = 'pending'`); n != 1 {
		t.Fatalf("qatorlar: %d", n)
	}
	for name, c := range map[string]struct {
		in   DeclareInput
		want string
	}{
		"katta":               {f.declare(make([]byte, 1001), 1, start, time.Minute), "validation_failed"},
		"kelajak":             {f.declare(webm, 2, clock, 30*time.Second+time.Millisecond), "scope_denied"},
		"dars boshidan oldin": {f.declare(webm, 3, lessonStart.Add(-time.Second), time.Minute), "scope_denied"},
		"ruxsatdan keyin":     {f.declare(webm, 4, lessonStart.Add(89*time.Minute), 2*time.Minute), "scope_denied"},
	} {
		if _, err := f.svc.Declare(ctx, f.device, c.in); code(err) != c.want {
			t.Errorf("%s: %v, kutilgan %s", name, err, c.want)
		}
	}
	// Kompyuter soati 30 s gacha oldinda bo‘lishi mumkin (imzo oynasi): bo‘lagi yo‘qolmaydi.
	if _, err := f.svc.Declare(ctx, f.device, f.declare(webm, 6, clock, 30*time.Second)); err != nil {
		t.Fatalf("30 s oldinda: %v", err)
	}
	other := deviceauth.Device{ID: f.Device(t, f.Room, &clock), OrganizationID: f.Org, SiteID: f.Site}
	if _, err := f.svc.Declare(ctx, other, f.declare(webm, 5, start, time.Minute)); code(err) != "scope_denied" {
		t.Fatalf("ruxsatsiz qurilma: %v", err)
	}
	f.svc.Store.CaptureEnabled = false
	if _, err := f.svc.Declare(ctx, f.device, in); code(err) != "capability_unavailable" {
		t.Fatalf("o‘chiq: %v", err)
	}
}

// Nest’ning aniq xatti-harakati (hisobotdagi so‘rovga javob): dars tugagach kelgan oxirgi segment faqat segment tugashi darsning
// haqiqiy tugashidan (ended_at) va a’zolikdan chiqishdan (released_at) kech bo‘lmasa qabul qilinadi; e’lon dars paytida qilingan bo‘lsa,
// baytlar dars tugagandan keyin ham qabul qilinadi.
func TestTailSegmentAfterTheLessonEnds(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	body := webm
	// Dars paytida e’lon qilingan segment [09:40, 09:50].
	during := f.declare(body, 0, lessonStart.Add(40*time.Minute), 10*time.Minute)
	id, err := f.svc.Declare(ctx, f.device, during)
	if err != nil {
		t.Fatal(err)
	}
	ended := lessonStart.Add(50 * time.Minute)
	f.exec(t, `UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, ended)
	f.exec(t, `UPDATE lesson_devices SET released_at = $1`, ended)
	if err := f.svc.Receive(ctx, f.device, id, int64(len(body)), bytes.NewReader(body)); err != nil {
		t.Fatalf("dars paytida e’lon qilingan, tugagach yuklangan: %v", err)
	}
	// Tugash lahzasida tugaydigan segment (end == ended_at) e’lon qilinadi; 1 ms keyin tugaydigani rad etiladi (scope_denied).
	exact := f.declare(body, 1, ended.Add(-time.Minute), time.Minute)
	if _, err := f.svc.Declare(ctx, f.device, exact); err != nil {
		t.Fatalf("end == ended_at: %v", err)
	}
	late := f.declare(body, 2, ended.Add(-time.Minute), time.Minute+time.Millisecond)
	if _, err := f.svc.Declare(ctx, f.device, late); code(err) != "scope_denied" {
		t.Fatalf("end == ended_at + 1ms: %v", err)
	}
}

func TestReceiveStreamsAndVerifies(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	start := lessonStart.Add(10 * time.Minute)
	in := f.declare(webm, 0, start, time.Minute)
	id, _ := f.svc.Declare(ctx, f.device, in)
	if err := f.svc.Receive(ctx, f.device, id, int64(len(webm))-1, bytes.NewReader(webm)); code(err) != "validation_failed" {
		t.Fatalf("uzunlik: %v", err)
	}
	if err := f.svc.Receive(ctx, f.device, id, int64(len(webm)), bytes.NewReader(bytes.Repeat([]byte{0}, len(webm)))); code(err) != "validation_failed" {
		t.Fatalf("mazmun: %v", err)
	}
	other := deviceauth.Device{ID: f.Device(t, f.Room, &clock), OrganizationID: f.Org, SiteID: f.Site}
	if err := f.svc.Receive(ctx, other, id, int64(len(webm)), bytes.NewReader(webm)); code(err) != "scope_denied" {
		t.Fatalf("begona qurilma: %v", err)
	}
	if err := f.svc.Receive(ctx, f.device, id, int64(len(webm)), bytes.NewReader(webm)); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.Receive(ctx, f.device, id, int64(len(webm)), bytes.NewReader(webm)); err != nil {
		t.Fatalf("takror: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(f.dir, id)); !bytes.Equal(got, webm) {
		t.Fatal("disk")
	}
	entries, _ := os.ReadDir(f.dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".upload-") {
			t.Fatalf("vaqtinchalik fayl qoldi: %s", e.Name())
		}
	}
	// Kvotadan oshgan yuklash qabul qilinadi; eng eskisini keyingi Purge o‘chiradi (yangisidan boshlab sig‘adiganlari qoladi).
	f.svc.Store.QuotaBytes = int64(len(webm)) + 10
	next := f.declare(mp4(), 1, start.Add(time.Minute), time.Minute)
	second, _ := f.svc.Declare(ctx, f.device, next)
	if err := f.svc.Receive(ctx, f.device, second, int64(len(mp4())), bytes.NewReader(mp4())); err != nil {
		t.Fatalf("kvota: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_recordings WHERE status = 'ready'`); n != 2 {
		t.Fatalf("yuklash kvotani hisoblamaydi: %d", n)
	}
	f.exec(t, `UPDATE lesson_recordings SET created_at = created_at - interval '1 second' WHERE id = $1`, id)
	if _, err := f.svc.Store.Purge(ctx, f.DB, clock, false); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_recordings WHERE status = 'ready'`); n != 1 {
		t.Fatalf("tayyor: %d", n)
	}
	if _, err := os.Stat(filepath.Join(f.dir, id)); !os.IsNotExist(err) {
		t.Fatalf("eski fayl o‘chirilmadi: %v", err)
	}
}

func TestViewNamesByMagicBytesAndAudits(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	upload := func(seq int64, body []byte) string {
		id, err := f.svc.Declare(ctx, f.device, f.declare(body, seq, lessonStart.Add(time.Duration(10+seq)*time.Minute), time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		if err := f.svc.Receive(ctx, f.device, id, int64(len(body)), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
		return id
	}
	w, m, unknown := upload(0, webm), upload(1, mp4()), upload(2, bytes.Repeat([]byte("x"), 50))
	for id, want := range map[string]string{w: "pc-Algebra-0.webm", m: "pc-Algebra-1.mp4", unknown: "pc-Algebra-2.webm"} {
		file, err := f.svc.View(ctx, f.admin(), "c-"+id, id)
		if err != nil || file.Name != want {
			t.Fatalf("%s: %+v %v", want, file, err)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'recording.view' AND result = 'succeeded'`); n != 3 {
		t.Fatalf("audit: %d", n)
	}
	teacher := &access.Actor{UserID: f.Teacher, OrganizationID: f.Org, RoomIDs: []string{f.Room}, Assignments: []access.Assignment{{Role: "teacher", OrganizationID: f.Org, SiteID: &f.Site}}}
	if _, err := f.svc.View(ctx, teacher, "c-t", w); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("teacher: %v", err)
	}
	if _, err := f.svc.View(ctx, f.admin(), "c-n", "nope"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("yaroqsiz id: %v", err)
	}
	os.Remove(filepath.Join(f.dir, w))
	if _, err := f.svc.View(ctx, f.admin(), "c-m", w); code(err) != "not_found" {
		t.Fatalf("fayl yo‘q: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'recording.view' AND result = 'succeeded'`); n != 3 {
		t.Fatalf("fayl yo‘q bo‘lsa audit yozilmaydi: %d", n)
	}
}

func TestAdminListings(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.exec(t, `UPDATE devices SET hostname = 'pc-10' WHERE id = $1`, f.device.ID)
	second := deviceauth.Device{ID: f.Device(t, f.Room, &clock), OrganizationID: f.Org, SiteID: f.Site}
	f.exec(t, `UPDATE devices SET hostname = 'PC-02' WHERE id = $1`, second.ID)
	f.exec(t, `INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id, joined_at) VALUES ($1, $2, $3, $4, $5)`, f.lesson, second.ID, f.Org, f.Site, lessonStart)
	f.exec(t, `INSERT INTO lesson_recording_grants (organization_id, site_id, lesson_id, device_id, starts_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
		f.Org, f.Site, f.lesson, second.ID, lessonStart, lessonStart.Add(90*time.Minute))
	// Bir kompyuterning bir necha bo‘lagi ro‘yxatda bitta qator; kutilayotgan (yuklanmagan) bo‘lakning o‘zi kompyuterni qo‘shmaydi.
	pending := deviceauth.Device{ID: f.Device(t, f.Room, &clock), OrganizationID: f.Org, SiteID: f.Site}
	f.exec(t, `INSERT INTO lesson_recordings (organization_id, site_id, lesson_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, $4, 0, $5, 1000, 5, $6, 'pending', $5)`, f.Org, f.Site, f.lesson, pending.ID, clock, sum(nil))
	for i, d := range []deviceauth.Device{f.device, second, second} {
		body := append([]byte{0x1a, 0x45, 0xdf, 0xa3}, byte(i))
		start := lessonStart.Add(time.Duration(10+i) * time.Minute)
		id, err := f.svc.Declare(ctx, d, f.declare(body, int64(i), start, time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		if err := f.svc.Receive(ctx, d, id, int64(len(body)), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	lessons, err := f.svc.OfRoom(ctx, f.admin(), "c1", f.Room)
	if err != nil || len(lessons) != 1 || len(lessons[0].Devices) != 2 {
		t.Fatalf("xona: %+v %v", lessons, err)
	}
	// `localeCompare`: "PC-02" < "pc-10" (katta-kichik harfsiz, so‘ng raqam).
	if *lessons[0].Devices[0].Hostname != "PC-02" || lessons[0].Title == nil || *lessons[0].Title != "Algebra" {
		t.Fatalf("tartib: %+v", lessons[0])
	}
	want := fmt.Sprintf(`"devices":[{"deviceId":"%s","hostname":"PC-02"},{"deviceId":"%s","hostname":"pc-10"}]`, second.ID, f.device.ID)
	if raw, _ := json.Marshal(lessons[0]); !strings.Contains(string(raw), want) {
		t.Fatalf("shakl: %s", raw)
	}
	out, err := f.svc.OfDevice(ctx, f.admin(), "c2", f.device.ID, lessonStart, lessonStart.Add(2*time.Hour))
	if err != nil || len(out.Segments) != 1 || out.Segments[0].LessonID == nil || *out.Segments[0].LessonID != f.lesson {
		t.Fatalf("kompyuter: %+v %v", out, err)
	}
	if out, _ = f.svc.OfDevice(ctx, f.admin(), "c3", f.device.ID, lessonStart.Add(time.Hour), lessonStart.Add(2*time.Hour)); len(out.Segments) != 0 {
		t.Fatalf("oraliqdan tashqari: %+v", out)
	}
	if _, err := f.svc.OfRoom(ctx, f.admin(), "c4", "00000000-0000-4000-8000-000000000000"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("noma’lum xona: %v", err)
	}
	f.svc.Store = nil
	if lessons, err := f.svc.OfRoom(ctx, f.admin(), "c5", f.Room); err != nil || len(lessons) != 0 {
		t.Fatalf("ombor yo‘q: %v %v", lessons, err)
	}
}

func TestDeclareRefusedWhenTheArchiveIsMissingButHasRows(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.svc.Store.Dir = filepath.Join(t.TempDir(), "missing")
	if _, err := f.svc.Declare(ctx, f.device, f.declare(webm, 0, lessonStart.Add(10*time.Minute), time.Minute)); err != nil {
		t.Fatalf("bo‘sh o‘rnatish katalog yaratadi: %v", err)
	}
	os.RemoveAll(f.svc.Store.Dir)
	if _, err := f.svc.Declare(ctx, f.device, f.declare(webm, 1, lessonStart.Add(12*time.Minute), time.Minute)); code(err) != "upstream_unavailable" {
		t.Fatalf("ulanmagan arxiv: %v", err)
	}
}

// Sekin segment yuklash tugaganda httpx.Work konteksti muddati o‘tgan bo‘ladi; DB bosqichi yangi kontekst bilan yurishi kerak.
func TestSlowUploadOutlivesTheWorkContext(t *testing.T) {
	f := newFixture(t)
	id, err := f.svc.Declare(t.Context(), f.device, f.declare(webm, 0, lessonStart.Add(10*time.Minute), time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
	defer cancel()
	if err := f.svc.Receive(ctx, f.device, id, int64(len(webm)), testbody.Slow(webm, 4, 100*time.Millisecond)); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_recordings WHERE status = 'ready'`); n != 1 {
		t.Fatalf("tayyor: %d", n)
	}
}

// Mijoz uzilsa vaqtinchalik fayl o‘chadi, segment pending qoladi (qayta urinish o‘tadi).
func TestDisconnectMidUploadLeavesNothing(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	id, _ := f.svc.Declare(ctx, f.device, f.declare(webm, 0, lessonStart.Add(10*time.Minute), time.Minute))
	if err := f.svc.Receive(ctx, f.device, id, int64(len(webm)), testbody.Broken(webm, 50)); err == nil {
		t.Fatal("uzilish xato bo‘lishi kerak")
	}
	entries, _ := os.ReadDir(f.dir)
	for _, e := range entries {
		if e.Name() != ".netschool-archive" { // birinchi e’londa yangi o‘rnatishga yoziladi
			t.Fatalf("qoldiq: %s", e.Name())
		}
	}
	if f.count(t, `SELECT count(*) FROM lesson_recordings WHERE status = 'ready'`) != 0 {
		t.Fatal("tayyor segment qoldi")
	}
	if err := f.svc.Receive(ctx, f.device, id, int64(len(webm)), bytes.NewReader(webm)); err != nil {
		t.Fatalf("qayta urinish: %v", err)
	}
}

// Yozuvlar uchun ham belgisiz ulanmagan hajmga e’lon yozilmaydi: ready qatorlar bor, papka mavjud-u bo‘sh.
func TestDeclareRefusedWithoutTheSentinelWhenRowsExist(t *testing.T) {
	f := newFixture(t)
	f.exec(t, `INSERT INTO lesson_recordings (organization_id, site_id, lesson_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, $4, 99, $5, 1000, 5, $6, 'ready', $5)`, f.Org, f.Site, f.lesson, f.device.ID, clock, sum([]byte("x")))
	in := f.declare(webm, 0, lessonStart.Add(10*time.Minute), time.Minute)
	if _, err := f.svc.Declare(t.Context(), f.device, in); code(err) != "upstream_unavailable" {
		t.Fatalf("belgisiz: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_recordings WHERE status = 'pending'`); n != 0 {
		t.Fatalf("e’lon yozildi: %d", n)
	}
	os.WriteFile(filepath.Join(f.dir, ".netschool-archive"), nil, 0o600)
	if _, err := f.svc.Declare(t.Context(), f.device, in); err != nil {
		t.Fatalf("belgi bilan: %v", err)
	}
}
