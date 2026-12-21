package policy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testbody"
)

func (f *fixture) admin() *access.Actor {
	return &access.Actor{UserID: f.Classroom.Admin, OrganizationID: f.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: f.Org}}}
}

func baseline(t *testing.T, raw string) *jsonord.Obj {
	t.Helper()
	var b httpx.Body
	if err := json.Unmarshal([]byte(raw), &b); err != nil {
		t.Fatal(err)
	}
	doc, ok := ParseBaselineDocument(b)
	if !ok {
		t.Fatalf("yaroqsiz hujjat: %s", raw)
	}
	return doc
}

func (f *fixture) count(t *testing.T, query string, args ...any) (n int) {
	t.Helper()
	if err := f.DB.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestBaselineVersionsRestoreAndEffective(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	svc, admin := f.svc, f.admin()
	status, v1, err := svc.PutBaseline(ctx, admin, "c1", nil, 0, baseline(t, `{"schemaVersion":1,"web":{"blocked":["B.com"]}}`), nil)
	if err != nil || status != http.StatusCreated || v1.Version != 1 || v1.Layer != "baseline" || v1.SiteID != nil {
		t.Fatalf("v1: %d %+v %v", status, v1, err)
	}
	// Mazmun bir xil: 200 va joriy versiya; eski If-Match: conflict.
	if status, same, err := svc.PutBaseline(ctx, admin, "c2", nil, 1, baseline(t, `{"web":{"blocked":["b.com"]},"schemaVersion":1}`), nil); err != nil || status != http.StatusOK || same.ID != v1.ID {
		t.Fatalf("takror: %d %+v %v", status, same, err)
	}
	if _, _, err := svc.PutBaseline(ctx, admin, "c3", nil, 0, baseline(t, `{"schemaVersion":1}`), nil); code(err) != "conflict" {
		t.Fatalf("eski If-Match: %v", err)
	}
	_, v2, err := svc.PutBaseline(ctx, admin, "c4", nil, 1, baseline(t, `{"schemaVersion":1,"browser":{"managed":true}}`), nil)
	if err != nil || v2.Version != 2 {
		t.Fatalf("v2: %+v %v", v2, err)
	}
	// v1 ni tiklash: yangi versiya, restored_from bilan, mazmun joriy bilan bir xil bo‘lmasa ham, bo‘lsa ham yangi qator.
	status, v3, err := svc.Restore(ctx, admin, "c5", v1.ID, 2, nil)
	if err != nil || status != http.StatusCreated || v3.Version != 3 || v3.RestoredFrom == nil || *v3.RestoredFrom != v1.ID || v3.ContentHash != v1.ContentHash {
		t.Fatalf("tiklash: %d %+v %v", status, v3, err)
	}
	versions, err := svc.ListBaseline(ctx, admin, "c6", nil)
	if err != nil || len(versions) != 3 || versions[0].Version != 3 || versions[2].Version != 1 {
		t.Fatalf("ro‘yxat: %d %v", len(versions), err)
	}
	// Bino qatlami tashkilot qatlami bilan birlashadi: qattiqrog‘i yutadi, bloklar birlashadi.
	_, _, err = svc.PutBaseline(ctx, admin, "c7", &f.Site, 0, baseline(t, `{"schemaVersion":1,"web":{"blocked":["a.com"]},"browser":{"managed":false}}`), nil)
	if err != nil {
		t.Fatal(err)
	}
	got, err := svc.GetBaseline(ctx, admin, "c8", &f.Site)
	if err != nil || got.Current == nil || got.Current.Version != 1 || !bytes.Contains([]byte(canon(t, got.Effective)), []byte(`"blocked":["a.com","b.com"]`)) {
		t.Fatalf("samarali: %+v %v", got, err)
	}
	eff, err := effectiveBaseline(ctx, f.DB, f.Org, f.Site)
	if err != nil || eff.Revision != (Revision{Org: 3, Site: 1}) || eff.Hash != got.Effective.Hash() {
		t.Fatalf("revision: %+v %v", eff, err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'policy.baseline_changed' AND result = 'succeeded'`); n != 4 {
		t.Fatalf("audit: %d", n)
	}
	// Teacher bazaviy siyosatni o‘zgartira olmaydi (audit qilingan 403), boshqa tashkilot versiyasi tiklanmaydi.
	teacher := f.teacher()
	if _, _, err := svc.PutBaseline(ctx, teacher, "c9", nil, 3, baseline(t, `{"schemaVersion":1}`), nil); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("teacher: %v", err)
	}
	if _, _, err := svc.Restore(ctx, admin, "c10", "00000000-0000-4000-8000-000000000000", 3, nil); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("noma’lum versiya: %v", err)
	}
	if _, err := svc.GetBaseline(ctx, admin, "c11", ptr("00000000-0000-4000-8000-000000000000")); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("noma’lum bino: %v", err)
	}
}

func ptr[T any](v T) *T { return &v }

func TestAppBlockNeedsConfirmedCountOnlyWhenTurnedOn(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.Device(t, f.Room, &clock)
	f.Device(t, f.OtherRoom, &clock)
	on := baseline(t, `{"schemaVersion":1,"os":{"blockAppInstall":true}}`)
	if n, err := f.svc.Impact(ctx, f.admin(), "c0", nil); err != nil || n != 2 {
		t.Fatalf("ta’sir: %d %v", n, err)
	}
	for name, confirm := range map[string]*int{"yo‘q": nil, "noto‘g‘ri": ptr(1)} {
		if _, _, err := f.svc.PutBaseline(ctx, f.admin(), "c1", nil, 0, on, confirm); code(err) != "confirmation_required" {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if _, _, err := f.svc.PutBaseline(ctx, f.admin(), "c2", nil, 0, on, ptr(2)); err != nil {
		t.Fatal(err)
	}
	// Allaqachon yoqilgan: tasdiq kerak emas.
	if _, _, err := f.svc.PutBaseline(ctx, f.admin(), "c3", nil, 1, baseline(t, `{"schemaVersion":1,"os":{"blockAppInstall":true,"standardUser":true}}`), nil); err != nil {
		t.Fatal(err)
	}
}

func jpeg(n int) []byte { return append([]byte{0xff, 0xd8, 0xff, 0xe0}, bytes.Repeat([]byte{1}, n)...) }

func TestWallpaperUploadSniffsAndPolicyRequiresStoredImage(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.svc.FilesDir = t.TempDir()
	admin := f.admin()
	if _, err := f.svc.UploadWallpaper(ctx, admin, "c1", nil, strings.NewReader("<svg/>")); code(err) != "validation_failed" {
		t.Fatalf("SVG: %v", err)
	}
	if _, err := f.svc.UploadWallpaper(ctx, admin, "c2", nil, strings.NewReader("")); code(err) != "validation_failed" {
		t.Fatalf("bo‘sh: %v", err)
	}
	if _, err := f.svc.UploadWallpaper(ctx, f.teacher(), "c3", nil, bytes.NewReader(jpeg(10))); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("teacher: %v", err)
	}
	image, err := f.svc.UploadWallpaper(ctx, admin, "c4", nil, bytes.NewReader(jpeg(100)))
	if err != nil || image.ContentType != "image/jpeg" || image.Size != 104 || len(image.SHA256) != 64 {
		t.Fatalf("yuklash: %+v %v", image, err)
	}
	// Vaqtinchalik fayl qolmaydi; rasm kontent nomi bilan turadi.
	entries, _ := os.ReadDir(filepath.Join(f.svc.FilesDir, "wallpapers"))
	if len(entries) != 1 || entries[0].Name() != image.SHA256+".jpg" {
		t.Fatalf("papka: %v", entries)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'policy.wallpaper_upload' AND details @> jsonb_build_object('sha256', $1::text)`, image.SHA256); n != 1 {
		t.Fatalf("audit: %d", n)
	}
	with := func(sha string, size int64) *jsonord.Obj {
		return baseline(t, `{"schemaVersion":1,"os":{"wallpaperImage":{"sha256":"`+sha+`","contentType":"image/jpeg","size":`+fmtInt(size)+`}}}`)
	}
	if _, _, err := f.svc.PutBaseline(ctx, admin, "c5", nil, 0, with(strings.Repeat("a", 64), 104), nil); code(err) != "validation_failed" {
		t.Fatalf("yuklanmagan rasm: %v", err)
	}
	if _, _, err := f.svc.PutBaseline(ctx, admin, "c6", nil, 0, with(image.SHA256, 999), nil); code(err) != "validation_failed" {
		t.Fatalf("hajm mos emas: %v", err)
	}
	if _, _, err := f.svc.PutBaseline(ctx, admin, "c7", nil, 0, with(image.SHA256, 104), nil); err != nil {
		t.Fatal(err)
	}
	device := deviceauth.Device{ID: f.Device(t, f.Room, &clock), OrganizationID: f.Org, SiteID: f.Site}
	file, err := f.svc.WallpaperForDevice(ctx, device, image.SHA256)
	if err != nil || file.ContentType != "image/jpeg" || file.Size != 104 {
		t.Fatalf("qurilma: %+v %v", file, err)
	}
	if _, err := f.svc.WallpaperForDevice(ctx, device, strings.Repeat("b", 64)); code(err) != "not_found" {
		t.Fatalf("begona rasm: %v", err)
	}
	if _, err := f.svc.WallpaperForPanel(ctx, admin, "c8", nil, image.SHA256); err != nil {
		t.Fatalf("panel: %v", err)
	}
	if _, err := f.svc.WallpaperForPanel(ctx, f.teacher(), "c8b", nil, image.SHA256); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("teacher tashkilot siyosatini o‘qiy olmaydi: %v", err)
	}
	if _, err := f.svc.WallpaperForPanel(ctx, admin, "c9", nil, "NOTHEX"); code(err) != "not_found" {
		t.Fatalf("yaroqsiz sha: %v", err)
	}
}

func fmtInt(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestReceiptsDeliveryAndStatus(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	admin := f.admin()
	id := f.Device(t, f.Room, &clock)
	f.DB.Exec(`INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id, joined_at) VALUES ($1, $2, $3, $4, $5)`, f.lesson, id, f.Org, f.Site, clock)
	device := deviceauth.Device{ID: id, OrganizationID: f.Org, SiteID: f.Site}
	if _, _, err := f.svc.PutBaseline(ctx, admin, "c1", nil, 0, baseline(t, `{"schemaVersion":1,"web":{"blocked":["x.com"]},"os":{"standardUser":true}}`), nil); err != nil {
		t.Fatal(err)
	}
	policy, err := f.svc.DevicePolicy(ctx, device)
	if err != nil || policy.Baseline.Revision.Org != 1 || policy.Lesson != nil {
		t.Fatalf("siyosat: %+v %v", policy, err)
	}
	statusOf := func() DeviceStatus {
		t.Helper()
		list, err := f.svc.Status(ctx, admin, "c", nil, &f.Site)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range list {
			if d.DeviceID == id {
				return d
			}
		}
		t.Fatal("qurilma yo‘q")
		return DeviceStatus{}
	}
	if s := statusOf(); s.Baseline.Status != "pending" || s.Baseline.Companion != nil {
		t.Fatalf("receipt’dan oldin: %+v", s.Baseline)
	}
	receipt := func(org int, state string, repaired ...string) *Receipt {
		rules := jsonord.NewObj()
		for _, k := range []string{"web.blocked", "os.standardUser"} {
			entry := jsonord.NewObj()
			entry.Set("state", state)
			rules.Set(k, entry)
		}
		return &Receipt{Layer: "baseline", Revision: Revision{Org: org}, Hash: policy.Baseline.Hash, Rules: rules, Repaired: repaired}
	}
	// Companion bazaviy qoidalarga javob bermaydi; helper javobi holatni belgilaydi.
	if err := f.svc.RecordReceipt(ctx, device, "helper", receipt(1, "applied", "os.standardUser"), "c-r1"); err != nil {
		t.Fatal(err)
	}
	if s := statusOf(); s.Baseline.Status != "applied" || s.Baseline.Helper == nil || s.Baseline.Helper.Status != "applied" {
		t.Fatalf("applied: %+v", s.Baseline)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'policy.drift_repaired' AND details @> '{"reporter":"helper"}'`); n != 1 {
		t.Fatalf("drift audit: %d", n)
	}
	// Eski revision natijasi yangisini bosmaydi (va audit yozilmaydi).
	if err := f.svc.RecordReceipt(ctx, device, "helper", receipt(0, "failed", "web.blocked"), "c-r2"); err != nil {
		t.Fatal(err)
	}
	if s := statusOf(); s.Baseline.Status != "applied" {
		t.Fatalf("eski receipt bosdi: %+v", s.Baseline)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'policy.drift_repaired'`); n != 1 {
		t.Fatalf("eski receipt auditi: %d", n)
	}
	if err := f.svc.RecordReceipt(ctx, device, "helper", receipt(1, "failed"), "c-r3"); err != nil {
		t.Fatal(err)
	}
	if s := statusOf(); s.Baseline.Status != "failed" {
		t.Fatalf("failed: %+v", s.Baseline)
	}
	// 15 daqiqadan eski receipt holatni tasdiqlamaydi.
	f.svc.Now = func() time.Time { return clock.Add(16 * time.Minute) }
	if s := statusOf(); s.Baseline.Status != "pending" {
		t.Fatalf("eskirgan: %+v", s.Baseline)
	}
	// Dars qatlami: faol dars a’zosiga beriladi va holati alohida.
	if _, _, err := f.svc.PutLesson(ctx, f.teacher(), "c-l", f.lesson, 0, doc("allowlist", "ok.com")); err != nil {
		t.Fatal(err)
	}
	policy, err = f.svc.DevicePolicy(ctx, device)
	if err != nil || policy.Lesson == nil || policy.Lesson.LessonID != f.lesson || policy.Lesson.LeaseSeconds != 120 {
		t.Fatalf("dars qatlami: %+v %v", policy.Lesson, err)
	}
	if s := statusOf(); s.Lesson == nil || s.Lesson.Status != "pending" || s.Lesson.Desired.Version != 1 {
		t.Fatalf("dars holati: %+v", s.Lesson)
	}
}

func TestStatusTargetValidationAndDenial(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.Device(t, f.Room, &clock)
	if _, err := f.svc.Status(ctx, f.admin(), "c1", nil, nil); code(err) != "validation_failed" {
		t.Fatalf("sitesiz: %v", err)
	}
	if _, err := f.svc.Status(ctx, f.admin(), "c2", ptr("nope"), nil); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("yaroqsiz xona: %v", err)
	}
	if list, err := f.svc.Status(ctx, f.admin(), "c3", &f.Room, nil); err != nil || len(list) != 1 {
		t.Fatalf("xona: %v %v", list, err)
	}
	other := f.teacher()
	other.RoomIDs = nil
	if _, err := f.svc.Status(ctx, other, "c4", &f.Room, nil); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("begona xona: %v", err)
	}
}

func TestSuspensionLifecycle(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	admin := f.admin()
	f.Device(t, f.Room, &clock)
	second := f.Device(t, f.Room, &clock)
	in := SuspensionInput{Kind: "rooms", IDs: []string{f.Room}, Minutes: 30}
	if _, _, err := f.svc.CreateSuspension(ctx, admin, "c1", "key-00000001", in); code(err) != "confirmation_required" {
		t.Fatalf("tasdiqsiz: %v", err)
	}
	in.Confirm = ptr(2)
	status, body, err := f.svc.CreateSuspension(ctx, admin, "c2", "key-00000001", in)
	if err != nil || status != http.StatusCreated {
		t.Fatalf("yaratish: %d %v", status, err)
	}
	var created Suspension
	json.Unmarshal(body, &created)
	if created.DeviceCount != 2 || created.SiteID != f.Site || created.CancelledAt != nil {
		t.Fatalf("ko‘rinish: %+v", created)
	}
	// Bir xil kalit va tana: saqlangan javob; boshqa tana: conflict. Ikkinchi istisno yaratilmagan.
	if s2, again, err := f.svc.CreateSuspension(ctx, admin, "c3", "key-00000001", in); err != nil || s2 != http.StatusCreated || !sameJSON(t, again, body) { // saqlangan javob jsonb tartibida (Nest ham shunday)
		t.Fatalf("replay: %d %s %v", s2, again, err)
	}
	other := in
	other.Minutes = 31
	if _, _, err := f.svc.CreateSuspension(ctx, admin, "c4", "key-00000001", other); err == nil {
		t.Fatal("boshqa tana conflict bo‘lishi kerak")
	}
	if n := f.count(t, `SELECT count(*) FROM app_block_suspensions`); n != 1 {
		t.Fatalf("istisnolar: %d", n)
	}
	// Helper siyosatida lease; ikki istisnodan eng kech tugaydigani.
	device := deviceauth.Device{ID: second, OrganizationID: f.Org, SiteID: f.Site}
	hp, err := f.svc.HelperPolicy(ctx, device)
	if err != nil || hp.AppBlockSuspension == nil || hp.AppBlockSuspension.ID != created.ID || hp.AppBlockSuspension.RemainingSeconds != 1800 {
		t.Fatalf("helper: %+v %v", hp.AppBlockSuspension, err)
	}
	list, err := f.svc.ListSuspensions(ctx, admin, "c5", &f.Site)
	if err != nil || len(list) != 1 || list[0].DeviceCount != 2 {
		t.Fatalf("ro‘yxat: %+v %v", list, err)
	}
	if _, err := f.svc.ListSuspensions(ctx, admin, "c6", nil); code(err) != "validation_failed" {
		t.Fatalf("sitesiz ro‘yxat: %v", err)
	}
	// Boshqa tashkilot yoki noma’lum xona: audit qilingan 403; bir nechta bino yoki bo‘sh xona: validation/conflict.
	if _, _, err := f.svc.CreateSuspension(ctx, admin, "c7", "key-00000002", SuspensionInput{Kind: "rooms", IDs: []string{"00000000-0000-4000-8000-000000000000"}, Minutes: 5}); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("noma’lum xona: %v", err)
	}
	empty := f.NewRoom(t, "bo‘sh")
	if _, _, err := f.svc.CreateSuspension(ctx, admin, "c8", "key-00000003", SuspensionInput{Kind: "rooms", IDs: []string{empty}, Minutes: 5}); code(err) != "conflict" {
		t.Fatalf("bo‘sh xona: %v", err)
	}
	if _, _, err := f.svc.CreateSuspension(ctx, f.teacher(), "c9", "key-00000004", in); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("teacher: %v", err)
	}
	cancelled, err := f.svc.CancelSuspension(ctx, admin, "c10", created.ID)
	if err != nil || cancelled.CancelledAt == nil || cancelled.DeviceCount != 2 {
		t.Fatalf("bekor: %+v %v", cancelled, err)
	}
	if _, err := f.svc.CancelSuspension(ctx, admin, "c11", created.ID); code(err) != "conflict" {
		t.Fatalf("ikkinchi bekor: %v", err)
	}
	if hp, _ := f.svc.HelperPolicy(ctx, device); hp.AppBlockSuspension != nil {
		t.Fatalf("bekordan keyin lease: %+v", hp.AppBlockSuspension)
	}
}

func TestExpiredSuspensionIsAuditedOnce(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	if _, _, err := f.svc.CreateSuspension(ctx, f.admin(), "c1", "key-00000001", SuspensionInput{Kind: "devices", IDs: []string{f.Device(t, f.Room, &clock)}, Minutes: 1}); err != nil {
		t.Fatal(err)
	}
	later := clock.Add(2 * time.Minute)
	for range 2 {
		tx, err := f.DB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := ExpireSuspensions(ctx, tx, later, "maintenance-test"); err != nil {
			t.Fatal(err)
		}
		tx.Commit()
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'policy.app_block_expired'`); n != 1 {
		t.Fatalf("audit: %d", n)
	}
}

func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		t.Fatal("JSON emas")
	}
	return canon(t, x) == canon(t, y)
}

// Sekin oboi yuklash tugaganda httpx.Work konteksti muddati o‘tgan bo‘ladi: rasm rename qilingan, audit esa yangi kontekst bilan yoziladi.
func TestSlowWallpaperUploadOutlivesTheWorkContext(t *testing.T) {
	f := newFixture(t)
	f.svc.FilesDir = t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
	defer cancel()
	image, err := f.svc.UploadWallpaper(ctx, f.admin(), "c1", nil, testbody.Slow(jpeg(400), 4, 100*time.Millisecond))
	if err != nil || image.Size != 404 {
		t.Fatalf("%+v %v", image, err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'policy.wallpaper_upload'`); n != 1 {
		t.Fatalf("audit: %d", n)
	}
}

// Mijoz uzilsa vaqtinchalik fayl o‘chadi, rasm ham audit ham yozilmaydi.
func TestWallpaperDisconnectMidUploadLeavesNothing(t *testing.T) {
	f := newFixture(t)
	f.svc.FilesDir = t.TempDir()
	if _, err := f.svc.UploadWallpaper(t.Context(), f.admin(), "c1", nil, testbody.Broken(jpeg(400), 100)); err == nil {
		t.Fatal("uzilish xato bo‘lishi kerak")
	}
	entries, _ := os.ReadDir(filepath.Join(f.svc.FilesDir, "wallpapers"))
	if len(entries) != 0 || f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'policy.wallpaper_upload'`) != 0 {
		t.Fatalf("qoldiq: %v", entries)
	}
}

// Buzilgan (`applied` obyekt emas) saqlangan receipt yangisini yozishga xalaqit bermaydi va nil dereferensga olib kelmaydi.
func TestReceiptOverACorruptStoredRowDoesNotPanic(t *testing.T) {
	f := newFixture(t)
	id := f.Device(t, f.Room, &clock)
	device := deviceauth.Device{ID: id, OrganizationID: f.Org, SiteID: f.Site}
	for _, applied := range []string{`[]`, `"x"`, `7`} {
		f.DB.Exec(`DELETE FROM policy_receipts`)
		if _, err := f.DB.Exec(`INSERT INTO policy_receipts (organization_id, site_id, device_id, layer, reporter, applied, content_hash, rules, repaired, reported_at)
			VALUES ($1, $2, $3, 'baseline', 'helper', $4::jsonb, $5, '{}', '[]', $6)`, f.Org, f.Site, id, applied, strings.Repeat("a", 64), clock); err != nil {
			t.Fatal(err)
		}
		r := &Receipt{Layer: "baseline", Revision: Revision{Org: 1}, Hash: strings.Repeat("b", 64), Rules: jsonord.NewObj()}
		if err := f.svc.RecordReceipt(t.Context(), device, "helper", r, "c1"); err != nil {
			t.Fatalf("%s: %v", applied, err)
		}
		var hash string
		f.DB.QueryRow(`SELECT content_hash FROM policy_receipts WHERE device_id = $1`, id).Scan(&hash)
		if hash != strings.Repeat("b", 64) {
			t.Fatalf("%s: yangi receipt yozilmadi", applied)
		}
	}
	if isOlder(&Receipt{Layer: "lesson", LessonID: "x", Version: 1}, nil) {
		t.Fatal("nil saqlangan qiymat eski emas")
	}
}
