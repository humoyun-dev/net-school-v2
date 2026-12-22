package lessonfiles

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testbody"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

var clock = time.Date(2026, 12, 1, 9, 15, 0, 123_000_000, time.UTC)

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
	now := func() time.Time { return clock }
	f := &fixture{Classroom: c, dir: dir}
	f.svc = &Service{DB: c.DB, Now: now, Commands: &commands.Service{DB: c.DB, Now: now},
		Store: &Store{Dir: dir, MaxBytes: 5000, QuotaBytes: 12_000, RetentionDays: 30}}
	id := c.Device(t, c.Room, &clock)
	if _, err := c.DB.Exec(`INSERT INTO device_capabilities (device_id, organization_id, report, reported_at) VALUES ($1, $2, $3::jsonb, $4)`,
		id, c.Org, `{"capabilities":{"classroom.files":{"state":"available"}}}`, clock); err != nil {
		t.Fatal(err)
	}
	f.device = deviceauth.Device{ID: id, OrganizationID: c.Org, SiteID: c.Site}
	f.lesson = c.Lesson(t, c.Room, c.Teacher, clock)
	return f
}

func (f *fixture) teacher() *access.Actor {
	return &access.Actor{UserID: f.Teacher, OrganizationID: f.Org, RoomIDs: []string{f.Room},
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

func sum(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func (f *fixture) names(t *testing.T) []string {
	t.Helper()
	entries, _ := os.ReadDir(f.dir)
	var out []string
	for _, e := range entries {
		if e.Name() != ".netschool-archive" { // birinchi yuklashda yangi o‘rnatishga yoziladi
			out = append(out, e.Name())
		}
	}
	return out
}

func TestShareStoresDeliversAndIsOwnedByTheLesson(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	body := bytes.Repeat([]byte{7}, 1000)
	file, err := f.svc.Share(ctx, f.teacher(), "c1", f.lesson, "Vazifa 1.docx", bytes.NewReader(body))
	if err != nil || file.Kind != "material" || file.Size != 1000 || file.Hostname != nil {
		t.Fatalf("yuklash: %+v %v", file, err)
	}
	stored, _ := os.ReadFile(filepath.Join(f.dir, file.ID))
	if !bytes.Equal(stored, body) || len(f.names(t)) != 1 {
		t.Fatalf("disk: %v", f.names(t))
	}
	// Har kompyuterga `file.deliver` buyrug‘i va nishon; audit yozuvi bitta.
	if n := f.count(t, `SELECT count(*) FROM commands c JOIN command_targets t ON t.command_id = c.id WHERE c.type = 'file.deliver' AND t.device_id = $1 AND t.status = 'pending'
		AND c.payload @> jsonb_build_object('fileId', $2::text, 'sha256', $3::text)`, f.device.ID, file.ID, sum(body)); n != 1 {
		t.Fatalf("buyruq: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.file_share'`); n != 1 {
		t.Fatalf("audit: %d", n)
	}
	// Dars B o‘qituvchisi A darsining fayliga tegolmaydi (403, audit qilingan); xom id ham, yaroqsiz id ham bir xil.
	other := f.teacher()
	other.UserID, other.RoomIDs = f.OtherRoomTeacher, []string{f.OtherRoom}
	if _, err := f.svc.Download(ctx, other, "c2", file.ID); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("boshqa dars yuklab olish: %v", err)
	}
	if err := f.svc.Remove(ctx, other, "c3", file.ID); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("boshqa dars o‘chirish: %v", err)
	}
	if _, err := f.svc.Share(ctx, other, "c4", f.lesson, "x", strings.NewReader("x")); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("boshqa dars yuklash: %v", err)
	}
	if _, err := f.svc.Download(ctx, f.teacher(), "c5", "nope"); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("yaroqsiz id: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE result = 'denied' AND action = 'command.issue'`); n != 4 {
		t.Fatalf("denied audit: %d", n)
	}
	// Xona ro‘yxati: egasi ko‘radi, boshqa xona o‘qituvchisi bo‘sh ro‘yxat oladi.
	lesson, files, err := f.svc.OfRoom(ctx, f.teacher(), f.Room)
	if err != nil || lesson == nil || *lesson != f.lesson || len(files) != 1 {
		t.Fatalf("ro‘yxat: %v %v %v", lesson, files, err)
	}
	if lesson, files, _ = f.svc.OfRoom(ctx, other, f.Room); lesson != nil || len(files) != 0 {
		t.Fatalf("begona ro‘yxat: %v %v", lesson, files)
	}
	// Qurilma faqat o‘z faol darsining materialini oladi.
	got, err := f.svc.DeviceDownload(ctx, f.device, file.ID)
	if err != nil || got.Size != 1000 || got.Name != "Vazifa 1.docx" {
		t.Fatalf("qurilma: %+v %v", got, err)
	}
	outside := deviceauth.Device{ID: f.Device(t, f.OtherRoom, &clock), OrganizationID: f.Org, SiteID: f.Site}
	if _, err := f.svc.DeviceDownload(ctx, outside, file.ID); code(err) != "scope_denied" {
		t.Fatalf("begona qurilma: %v", err)
	}
	if err := f.svc.Remove(ctx, f.teacher(), "c6", file.ID); err != nil {
		t.Fatal(err)
	}
	if len(f.names(t)) != 0 || f.count(t, `SELECT count(*) FROM lesson_files`) != 0 {
		t.Fatalf("o‘chirilmadi: %v", f.names(t))
	}
}

func TestShareLimitsAndEndedLesson(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	if _, err := f.svc.Share(ctx, f.teacher(), "c1", f.lesson, "a", bytes.NewReader(make([]byte, 6000))); code(err) != "validation_failed" {
		t.Fatalf("katta: %v", err)
	}
	if _, err := f.svc.Share(ctx, f.teacher(), "c2", f.lesson, "a", strings.NewReader("")); code(err) != "validation_failed" {
		t.Fatalf("bo‘sh: %v", err)
	}
	if len(f.names(t)) != 0 {
		t.Fatalf("vaqtinchalik fayl qoldi: %v", f.names(t))
	}
	for range 2 {
		if _, err := f.svc.Share(ctx, f.teacher(), "c3", f.lesson, "a", bytes.NewReader(make([]byte, 5000))); err != nil {
			t.Fatal(err)
		}
	}
	// Kvota 12 000: uchinchi 5000 sig‘maydi.
	var api *httpx.APIError
	if _, err := f.svc.Share(ctx, f.teacher(), "c4", f.lesson, "a", bytes.NewReader(make([]byte, 5000))); !errors.As(err, &api) || api.Code != "conflict" || api.Reason != "quota_exceeded" {
		t.Fatalf("kvota: %v", err)
	}
	f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, clock)
	if _, err := f.svc.Share(ctx, f.teacher(), "c5", f.lesson, "a", strings.NewReader("x")); !errors.As(err, &api) || api.Reason != "lesson_ended" {
		t.Fatalf("tugagan dars: %v", err)
	}
	// Tugagan darsning fayllari ro‘yxatda qoladi.
	if _, files, _ := f.svc.OfRoom(ctx, f.teacher(), f.Room); len(files) != 2 {
		t.Fatalf("tugagandan keyin: %d", len(files))
	}
	f.svc.Store = nil
	if _, err := f.svc.Share(ctx, f.teacher(), "c6", f.lesson, "a", strings.NewReader("x")); code(err) != "conflict" && code(err) != "capability_unavailable" {
		t.Fatalf("ombor yo‘q: %v", err)
	}
}

func TestSubmissionDeclareReceiveAndRetries(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	body := bytes.Repeat([]byte{3}, 700)
	in := DeclareInput{LessonID: f.lesson, Name: "ish.zip", Size: 700, SHA256: sum(body)}
	first, err := f.svc.Declare(ctx, f.device, in)
	if err != nil || first.Status != "created" {
		t.Fatalf("e’lon: %+v %v", first, err)
	}
	// Uzilgan urinish: takroriy e’lon o‘sha yozuvni (pending) qaytaradi, joy ikki marta band bo‘lmaydi.
	again, err := f.svc.Declare(ctx, f.device, in)
	if err != nil || again.ID != first.ID || again.Status != "pending" {
		t.Fatalf("takror: %+v %v", again, err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE kind = 'submission'`); n != 1 {
		t.Fatalf("qatorlar: %d", n)
	}
	if err := f.svc.Receive(ctx, f.device, first.ID, 699, bytes.NewReader(body)); code(err) != "validation_failed" {
		t.Fatalf("uzunlik: %v", err)
	}
	if err := f.svc.Receive(ctx, f.device, first.ID, 700, bytes.NewReader(bytes.Repeat([]byte{4}, 700))); code(err) != "validation_failed" {
		t.Fatalf("mazmun: %v", err)
	}
	if len(f.names(t)) != 0 {
		t.Fatalf("rad etilgan yuklashdan fayl qoldi: %v", f.names(t))
	}
	other := deviceauth.Device{ID: f.Device(t, f.Room, &clock), OrganizationID: f.Org, SiteID: f.Site}
	if err := f.svc.Receive(ctx, other, first.ID, 700, bytes.NewReader(body)); code(err) != "scope_denied" {
		t.Fatalf("begona qurilma: %v", err)
	}
	if err := f.svc.Receive(ctx, f.device, first.ID, 700, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	// Qayta yuklash va qayta e’lon: bitta fayl, bitta audit.
	if err := f.svc.Receive(ctx, f.device, first.ID, 700, bytes.NewReader(body)); err != nil {
		t.Fatalf("qayta yuklash: %v", err)
	}
	if done, err := f.svc.Declare(ctx, f.device, in); err != nil || done.Status != "ready" || done.ID != first.ID {
		t.Fatalf("tayyor: %+v %v", done, err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.file_submit'`); n != 1 || len(f.names(t)) != 1 {
		t.Fatalf("audit %d, fayllar %v", n, f.names(t))
	}
	// Teacher ro‘yxatida kompyuter nomi bilan ko‘rinadi.
	if _, files, _ := f.svc.OfRoom(ctx, f.teacher(), f.Room); len(files) != 1 || files[0].Hostname == nil || *files[0].Hostname != "pc" {
		t.Fatalf("ro‘yxat: %+v", files)
	}
}

// Audit #04: yuklash o‘rtasida dars tugasa yoki a’zolik uzilsa tayyor fayl qolmaydi; e’lon boshqa darsga o‘tmaydi.
// dbb4a09 Companion `lessonId` yubormaydi: qurilmaning faol darsi olinadi, darsda bo‘lmasa rad etiladi.
func TestSubmissionWithoutLessonIDUsesTheActiveLesson(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	in, ok := parseDeclare(httpx.Body{"name": []byte(`"ish.zip"`), "size": []byte(`3`), "sha256": []byte(`"` + sum([]byte("abc")) + `"`)})
	if !ok || in.LessonID != "" {
		t.Fatalf("eski tana: %+v %v", in, ok)
	}
	declared, err := f.svc.Declare(ctx, f.device, in)
	if err != nil || declared.Status != "created" {
		t.Fatalf("e’lon: %+v %v", declared, err)
	}
	if err := f.svc.Receive(ctx, f.device, declared.ID, 3, strings.NewReader("abc")); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE id = $1 AND lesson_id = $2 AND device_id = $3 AND status = 'ready'`, declared.ID, f.lesson, f.device.ID); n != 1 {
		t.Fatalf("yozuv: %d", n)
	}
	outside := deviceauth.Device{ID: f.Device(t, f.OtherRoom, &clock), OrganizationID: f.Org, SiteID: f.Site}
	if _, err := f.svc.Declare(ctx, outside, in); code(err) != "scope_denied" {
		t.Fatalf("darssiz qurilma: %v", err)
	}
}

func TestSubmissionDoesNotSurviveTheLessonOrMembership(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	body := bytes.Repeat([]byte{9}, 100)
	in := DeclareInput{LessonID: f.lesson, Name: "ish.zip", Size: 100, SHA256: sum(body)}
	declared, err := f.svc.Declare(ctx, f.device, in)
	if err != nil {
		t.Fatal(err)
	}
	f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, clock)
	f.DB.Exec(`UPDATE lesson_devices SET released_at = $1`, clock)
	if err := f.svc.Receive(ctx, f.device, declared.ID, 100, bytes.NewReader(body)); code(err) != "scope_denied" {
		t.Fatalf("tugagan dars: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE status = 'ready'`); n != 0 || len(f.names(t)) != 0 {
		t.Fatalf("tayyor fayl qoldi: %d %v", n, f.names(t))
	}
	if _, err := f.svc.Declare(ctx, f.device, in); code(err) != "scope_denied" {
		t.Fatalf("tugagan darsga e’lon: %v", err)
	}
	// Yangi dars: eski e’lon yangi darsga o‘tmaydi (Receive faqat fayl darsi faol bo‘lsa).
	next := f.Lesson(t, f.Room, f.Teacher, clock.Add(time.Hour))
	if err := f.svc.Receive(ctx, f.device, declared.ID, 100, bytes.NewReader(body)); code(err) != "scope_denied" {
		t.Fatalf("eski e’lon yangi darsda: %v (%s)", err, next)
	}
}

func TestSubmissionQuotaAndDiscard(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	declare := func(name string) (*Declared, error) {
		body := []byte(name)
		return f.svc.Declare(ctx, f.device, DeclareInput{LessonID: f.lesson, Name: name, Size: int64(len(body)), SHA256: sum(body)})
	}
	a, err := declare("a")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := declare("b"); err != nil {
		t.Fatal(err)
	}
	// Bir vaqtda ko‘pi bilan 2 ta yuklanmagan e’lon.
	var api *httpx.APIError
	if _, err := declare("c"); !errors.As(err, &api) || api.Reason != "quota_exceeded" {
		t.Fatalf("ochiq e’lonlar: %v", err)
	}
	// Chala yuklashni bekor qilish joyni bo‘shatadi; boshqa qurilma yoki begona dars fayliga ta’sir qilmaydi.
	other := deviceauth.Device{ID: f.Device(t, f.Room, &clock), OrganizationID: f.Org, SiteID: f.Site}
	f.DB.Exec(`INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id, joined_at) VALUES ($1, $2, $3, $4, $5)`, f.lesson, other.ID, f.Org, f.Site, clock)
	if err := f.svc.Discard(ctx, other, f.lesson, a.ID); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE id = $1`, a.ID); n != 1 {
		t.Fatal("begona qurilma e’lonni o‘chirdi")
	}
	if err := f.svc.Discard(ctx, f.device, f.lesson, a.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.Discard(ctx, f.device, f.lesson, a.ID); err != nil { // takror xavfsiz
		t.Fatal(err)
	}
	if _, err := declare("c"); err != nil {
		t.Fatalf("bo‘shagan joy: %v", err)
	}
	if err := f.svc.Discard(ctx, f.device, "nope", a.ID); code(err) != "scope_denied" {
		t.Fatalf("yaroqsiz dars: %v", err)
	}
	if _, err := f.svc.Declare(ctx, f.device, DeclareInput{LessonID: f.lesson, Name: "big", Size: 6000, SHA256: sum([]byte("big"))}); code(err) != "validation_failed" {
		t.Fatalf("katta e’lon: %v", err)
	}
}

func TestPurgeRespectsTheArchiveMarker(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	file, err := f.svc.Share(ctx, f.teacher(), "c1", f.lesson, "a", bytes.NewReader([]byte("hello")))
	if err != nil {
		t.Fatal(err)
	}
	late := clock.Add(31 * 24 * time.Hour)
	// Hajm ulanmagan (fayl yo‘q, belgi yo‘q, qatorlar bor): hech narsa o‘chirilmaydi.
	os.Remove(filepath.Join(f.dir, file.ID))
	os.Remove(filepath.Join(f.dir, ".netschool-archive"))
	if n, err := f.svc.Store.Purge(ctx, f.DB, late); err != nil || n != 0 {
		t.Fatalf("ishonchsiz: %d %v", n, err)
	}
	os.WriteFile(filepath.Join(f.dir, ".netschool-archive"), nil, 0o600)
	if n, err := f.svc.Store.Purge(ctx, f.DB, late); err != nil || n != 1 {
		t.Fatalf("belgi bilan: %d %v", n, err)
	}
}

func TestUploadRefusedWhenTheArchiveLooksUnmounted(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.DB.Exec(`INSERT INTO lesson_files (organization_id, site_id, lesson_id, kind, name, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 'material', 'old', 5, $4, 'ready', $5)`, f.Org, f.Site, f.lesson, sum([]byte("x")), clock)
	// Qatorlar bor, papka bo‘sh va belgisiz: yuklash UUID faylini yaratib, tozalashni aldamasligi kerak.
	if _, err := f.svc.Share(ctx, f.teacher(), "c1", f.lesson, "a", strings.NewReader("hello")); code(err) != "upstream_unavailable" {
		t.Fatalf("ulanmagan hajm: %v", err)
	}
	if len(f.names(t)) != 0 {
		t.Fatalf("fayl yozildi: %v", f.names(t))
	}
	os.WriteFile(filepath.Join(f.dir, ".netschool-archive"), nil, 0o600)
	if _, err := f.svc.Share(ctx, f.teacher(), "c2", f.lesson, "a", strings.NewReader("hello")); err != nil {
		t.Fatalf("belgi bilan: %v", err)
	}
}

// httpx.Work konteksti tana oqimi davomida ham ishlaydi: sekin yuklash tugaganda u muddati o‘tgan bo‘ladi. DB bosqichi yangi
// kontekst bilan yurishi kerak (aks holda fayl diskda, javob 500, qayta urinish ham xuddi shunday yiqiladi).
func TestSlowUploadsOutliveTheWorkContext(t *testing.T) {
	f := newFixture(t)
	short := func() (context.Context, context.CancelFunc) {
		return context.WithTimeout(t.Context(), 150*time.Millisecond)
	}
	ctx, cancel := short()
	defer cancel()
	body := bytes.Repeat([]byte{1}, 400)
	file, err := f.svc.Share(ctx, f.teacher(), "c1", f.lesson, "a.bin", testbody.Slow(body, 4, 100*time.Millisecond))
	if err != nil || file.Size != 400 {
		t.Fatalf("Share: %+v %v", file, err)
	}
	work := bytes.Repeat([]byte{2}, 400)
	declared, err := f.svc.Declare(t.Context(), f.device, DeclareInput{LessonID: f.lesson, Name: "ish.zip", Size: 400, SHA256: sum(work)})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel = short()
	defer cancel()
	if err := f.svc.Receive(ctx, f.device, declared.ID, 400, testbody.Slow(work, 4, 100*time.Millisecond)); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE status = 'ready'`); n != 2 || len(f.names(t)) != 2 {
		t.Fatalf("tayyor %d, fayllar %v", n, f.names(t))
	}
}

// Mijoz yuklash o‘rtasida uzilsa vaqtinchalik fayl o‘chadi, qator yaratilmaydi/tayyor bo‘lmaydi.
func TestDisconnectMidUploadLeavesNothing(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	body := bytes.Repeat([]byte{1}, 400)
	if _, err := f.svc.Share(ctx, f.teacher(), "c1", f.lesson, "a.bin", testbody.Broken(body, 100)); err == nil {
		t.Fatal("uzilish xato bo‘lishi kerak")
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files`); n != 0 || len(f.names(t)) != 0 {
		t.Fatalf("Share: qator %d, fayllar %v", n, f.names(t))
	}
	declared, _ := f.svc.Declare(ctx, f.device, DeclareInput{LessonID: f.lesson, Name: "ish.zip", Size: 400, SHA256: sum(body)})
	if err := f.svc.Receive(ctx, f.device, declared.ID, 400, testbody.Broken(body, 100)); err == nil {
		t.Fatal("uzilish xato bo‘lishi kerak")
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE status = 'ready'`); n != 0 || len(f.names(t)) != 0 {
		t.Fatalf("Receive: tayyor %d, fayllar %v", n, f.names(t))
	}
	if err := f.svc.Receive(ctx, f.device, declared.ID, 400, bytes.NewReader(body)); err != nil { // qayta urinish o‘tadi
		t.Fatalf("qayta urinish: %v", err)
	}
}

// Qurilma e’lon qilish yo‘li ham ulanmagan hajmga yozmaydi (belgi yo‘q, fayl yo‘q, qatorlar bor): 503.
func TestDeclareRefusedWhenTheArchiveLooksUnmounted(t *testing.T) {
	f := newFixture(t)
	f.DB.Exec(`INSERT INTO lesson_files (organization_id, site_id, lesson_id, kind, name, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 'material', 'old', 5, $4, 'ready', $5)`, f.Org, f.Site, f.lesson, sum([]byte("x")), clock)
	in := DeclareInput{LessonID: f.lesson, Name: "ish.zip", Size: 5, SHA256: sum([]byte("hello"))}
	if _, err := f.svc.Declare(t.Context(), f.device, in); code(err) != "upstream_unavailable" {
		t.Fatalf("belgisiz: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE kind = 'submission'`); n != 0 {
		t.Fatalf("e’lon yozildi: %d", n)
	}
	os.WriteFile(filepath.Join(f.dir, ".netschool-archive"), nil, 0o600)
	if _, err := f.svc.Declare(t.Context(), f.device, in); err != nil {
		t.Fatalf("belgi bilan: %v", err)
	}
}

// Faol A darsidagi qurilma boshqa B darsining faylini ololmaydi (Nest `scope_denied`).
func TestDeviceCannotDownloadAnotherLessonsFile(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	file, err := f.svc.Share(ctx, f.teacher(), "c1", f.lesson, "a.txt", strings.NewReader("hello"))
	if err != nil {
		t.Fatal(err)
	}
	other := deviceauth.Device{ID: f.Device(t, f.OtherRoom, &clock), OrganizationID: f.Org, SiteID: f.Site}
	f.Lesson(t, f.OtherRoom, f.OtherRoomTeacher, clock) // B darsi faol, qurilma uning a’zosi
	if _, err := f.svc.DeviceDownload(ctx, other, file.ID); code(err) != "scope_denied" {
		t.Fatalf("boshqa darsning fayli: %v", err)
	}
	if _, err := f.svc.DeviceDownload(ctx, f.device, file.ID); err != nil {
		t.Fatalf("o‘z darsining fayli: %v", err)
	}
}

// afterFirstRead birinchi o‘qishda hook ishlatadi: dars yuklash O‘RTASIDA tugaydi (5 daqiqalik yuklash modeli).
type afterFirstRead struct {
	io.Reader
	hook func()
	once sync.Once
}

func (r *afterFirstRead) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	r.once.Do(r.hook)
	return n, err
}

// Uzoq yuklash paytida dars tugasa DB bosqichi (qulf ostida qayta o‘qish) yuklashni rad etadi: qator, fayl va buyruq qolmaydi.
func TestShareRefusedWhenTheLessonEndsDuringTheUpload(t *testing.T) {
	f := newFixture(t)
	body := &afterFirstRead{Reader: bytes.NewReader(bytes.Repeat([]byte{1}, 400)), hook: func() {
		f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, clock)
	}}
	var api *httpx.APIError
	if _, err := f.svc.Share(t.Context(), f.teacher(), "c1", f.lesson, "a.bin", body); !errors.As(err, &api) || api.Code != "conflict" || api.Reason != "lesson_ended" {
		t.Fatalf("yuklash paytida tugagan dars: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files`); n != 0 || len(f.names(t)) != 0 {
		t.Fatalf("qator %d, fayllar %v", n, f.names(t))
	}
	if n := f.count(t, `SELECT count(*) FROM commands WHERE type = 'file.deliver'`); n != 0 {
		t.Fatalf("buyruq qoldi: %d", n)
	}
}

// Talaba ishi yuklanayotganda dars tugasa ham tayyor fayl qolmaydi.
func TestSubmissionRefusedWhenTheLessonEndsDuringTheUpload(t *testing.T) {
	f := newFixture(t)
	work := bytes.Repeat([]byte{9}, 100)
	declared, err := f.svc.Declare(t.Context(), f.device, DeclareInput{LessonID: f.lesson, Name: "ish.zip", Size: 100, SHA256: sum(work)})
	if err != nil {
		t.Fatal(err)
	}
	body := &afterFirstRead{Reader: bytes.NewReader(work), hook: func() {
		f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, clock)
	}}
	if err := f.svc.Receive(t.Context(), f.device, declared.ID, 100, body); code(err) != "scope_denied" {
		t.Fatalf("yuklash paytida tugagan dars: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM lesson_files WHERE status = 'ready'`); n != 0 || len(f.names(t)) != 0 {
		t.Fatalf("tayyor %d, fayllar %v", n, f.names(t))
	}
}
