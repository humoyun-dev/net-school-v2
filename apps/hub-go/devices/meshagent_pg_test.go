package devices

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// fakeSource soxta MeshCentral: chaqiruvlarni sanaydi, gate yopiq tursa javobni kutadi, fail bo‘lsa xato qaytaradi.
type fakeSource struct {
	calls atomic.Int32
	gate  chan struct{}
	fail  atomic.Bool
	group string
}

func (f *fakeSource) Installer(_ context.Context, group, arch string) (string, []byte, error) {
	f.calls.Add(1)
	f.group = group
	if f.gate != nil {
		<-f.gate
	}
	if f.fail.Load() {
		return "", nil, errors.New("upstream")
	}
	return "mesh//" + arch, []byte("MZ-" + arch), nil
}

func TestMeshAgentDownloadCacheThrottleAndDomains(t *testing.T) {
	c := testdb.NewClassroom(t)
	db := c.DB
	now := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	advance := func(d time.Duration) { mu.Lock(); now = now.Add(d); mu.Unlock() }
	source := &fakeSource{}
	m := NewMeshAgent(db, clock, source)
	device := func(site string) deviceauth.Device {
		id := c.Device(t, "", nil)
		if _, err := db.Exec(`UPDATE devices SET site_id = $2 WHERE id = $1`, id, site); err != nil {
			t.Fatal(err)
		}
		return deviceauth.Device{ID: id, OrganizationID: c.Org, SiteID: site}
	}
	download := func(d deviceauth.Device, arch string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		m.Download(&httpx.Ctx{W: rec, R: httptest.NewRequest("GET", "/api/v1/device/mesh-agent?arch="+arch, nil), DB: db, CorrelationID: "corr"}, d, arch)
		return rec
	}
	audits := func(action string) int {
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM audit_events WHERE action = $1`, action).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	// Manbasiz hub: 409 capability_unavailable, hech narsa yozilmaydi.
	none := NewMeshAgent(db, clock, nil)
	rec := httptest.NewRecorder()
	none.Download(&httpx.Ctx{W: rec, R: httptest.NewRequest("GET", "/", nil), DB: db}, device(c.Site), "x64")
	if rec.Code != http.StatusConflict {
		t.Fatalf("manbasiz: %d %s", rec.Code, rec.Body)
	}

	// Bog‘lanmagan bino default domain’ga bog‘lanadi (bir marta audit), o‘rnatuvchi baytlari va sarlavhalari.
	a := device(c.Site)
	rec = download(a, "x64")
	if rec.Code != 200 || rec.Body.String() != "MZ-x64" || rec.Header().Get("Cache-Control") != "no-store" ||
		rec.Header().Get("Content-Type") != "application/octet-stream" || rec.Header().Get("Content-Length") != "6" ||
		rec.Header().Get("Content-Disposition") != `attachment; filename="meshagent.exe"` {
		t.Fatalf("yuklash: %d %q %v", rec.Code, rec.Body, rec.Header())
	}
	if source.group != "NetSchool — A bino" || audits("site.configure_mesh") != 1 || audits("mesh.agent_installer") != 1 {
		t.Fatalf("guruh %q, audit %d/%d", source.group, audits("site.configure_mesh"), audits("mesh.agent_installer"))
	}
	// Keshdan: manba qayta chaqirilmaydi, lekin har yuklash audit va cheklovga kiradi.
	for range 4 {
		if rec := download(a, "x64"); rec.Code != 200 {
			t.Fatalf("keshdan: %d", rec.Code)
		}
	}
	if source.calls.Load() != 1 || audits("site.configure_mesh") != 1 || audits("mesh.agent_installer") != 5 {
		t.Fatalf("chaqiruvlar %d, audit %d", source.calls.Load(), audits("mesh.agent_installer"))
	}
	// Soatiga 5 ta: oltinchisi 429, soat o‘tgach yana ruxsat.
	if rec := download(a, "x64"); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("cheklov: %d", rec.Code)
	}
	advance(time.Hour)
	// Kesh 10 daqiqadan keyin eskiradi: yangi yuklash.
	if rec := download(a, "x64"); rec.Code != 200 || source.calls.Load() != 2 {
		t.Fatalf("eskirgan kesh: %d %d", rec.Code, source.calls.Load())
	}

	// Bir vaqtda kelgan so‘rovlar bitta yuklashni bo‘lishadi; xato keshlanmaydi (503, keyingisi qayta so‘raydi).
	source.gate = make(chan struct{})
	source.fail.Store(true)
	var wg sync.WaitGroup
	codes := make([]int, 3)
	parallel := []deviceauth.Device{device(c.Site), device(c.Site), device(c.Site)}
	for i, d := range parallel {
		wg.Go(func() { codes[i] = download(d, "arm64").Code })
	}
	for source.calls.Load() != 3 {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond) // qolgan ikkitasi shu yuklashga qo‘shilsin
	close(source.gate)
	wg.Wait()
	if codes[0] != 503 || codes[1] != 503 || codes[2] != 503 || source.calls.Load() != 3 {
		t.Fatalf("parallel xato: %v %d", codes, source.calls.Load())
	}
	source.gate = nil
	source.fail.Store(false)
	if rec := download(device(c.Site), "arm64"); rec.Code != 200 || source.calls.Load() != 4 {
		t.Fatalf("xatodan keyin: %d %d", rec.Code, source.calls.Load())
	}

	// Boshqa domain’li bino: 409 mesh_domain_unsupported, yuklash ham audit ham yo‘q.
	if _, err := db.Exec(`UPDATE sites SET mesh_domain_id = 'lab' WHERE id = $1`, c.OtherSite); err != nil {
		t.Fatal(err)
	}
	before := source.calls.Load()
	rec = download(device(c.OtherSite), "x64")
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "mesh_domain_unsupported") || source.calls.Load() != before {
		t.Fatalf("boshqa domain: %d %s", rec.Code, rec.Body)
	}
	// Default domain’da boshqa bino bor: bog‘lanmagan bino ham unga qo‘shiladi va o‘z guruhining o‘rnatuvchisini oladi.
	third := scanID(t, c, `INSERT INTO sites (organization_id, name) VALUES ($1, 'C bino') RETURNING id`, c.Org)
	rec = download(device(third), "x64")
	if rec.Code != 200 || source.calls.Load() != before+1 {
		t.Fatalf("ikkinchi bino: %d %s", rec.Code, rec.Body)
	}
	if domain := scanID(t, c, `SELECT mesh_domain_id FROM sites WHERE id = $1`, third); domain != "" {
		t.Fatalf("ikkinchi bino domain’i: %q", domain)
	}
}

func scanID(t *testing.T, c *testdb.Classroom, q string, args ...any) string {
	t.Helper()
	var id string
	if err := c.DB.QueryRow(q, args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}
