package campus

// Ikki baza (markaz va maktab): markaz — shu paketning HTTP yo‘llari httptest TLS serverida, maktab — School.Tick.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
)

var publishers = []string{strings.Repeat("a", 40)}

type world struct {
	t               *testing.T
	mu              sync.Mutex
	offset          time.Duration
	central, school *testdb.Classroom
	hubs            *Central
	server          *httptest.Server
	s               *School
	key             ed25519.PrivateKey
	hubID, keyFile  string
	admin           *access.Actor
	packages        string
	catalog         string
	seen            int
	onDownload      func() // markaz paketni berishidan oldin
	syncAnswer      []byte // markazning sync javobi o‘rniga (200)
}

func (w *world) now() time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	return time.Now().Add(w.offset)
}

func (w *world) later(d time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.offset += d
}

func (w *world) one(db *sql.DB, query string, args ...any) string {
	w.t.Helper()
	var out sql.NullString
	if err := db.QueryRow(query, args...).Scan(&out); err != nil {
		w.t.Fatalf("%s: %v", query, err)
	}
	return out.String
}

func (w *world) exec(db *sql.DB, query string, args ...any) {
	w.t.Helper()
	if _, err := db.Exec(query, args...); err != nil {
		w.t.Fatalf("%s: %v", query, err)
	}
}

func newWorld(t *testing.T) *world {
	t.Helper()
	w := &world{t: t, central: testdb.NewClassroom(t), school: testdb.NewClassroom(t), packages: t.TempDir(), catalog: t.TempDir()}
	w.admin = &access.Actor{UserID: w.central.Admin, OrganizationID: w.central.Org,
		Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: w.central.Org}}}
	mux := httpx.Mux(w.central.DB, "https://unused", Routes(Deps{DB: w.central.DB, Now: w.now, PackagesDir: w.packages}), nil)
	w.server = httptest.NewTLSServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		w.mu.Lock()
		w.seen++
		w.mu.Unlock()
		if w.syncAnswer != nil && r.URL.Path == SyncPath {
			rw.Write(w.syncAnswer)
			return
		}
		if w.onDownload != nil && strings.HasPrefix(r.URL.Path, "/api/v1/campus/packages/") {
			w.onDownload()
		}
		mux.ServeHTTP(rw, r)
	}))
	t.Cleanup(w.server.Close)
	w.hubs = &Central{DB: w.central.DB, Now: w.now, PackagesDir: w.packages}
	w.hubID, w.key, w.keyFile = w.join("Kampus 2")
	w.exec(w.school.DB, `INSERT INTO central_link (id, hub_id, joined_at) VALUES (1, $1, now())`, w.hubID)
	w.s = w.newSchool(w.server)
	return w
}

func (w *world) newSchool(trusted *httptest.Server) *School {
	w.t.Helper()
	s, err := NewSchool(SchoolDeps{DB: w.school.DB, Now: w.now,
		Power:    &power.Service{DB: w.school.DB, Now: w.now},
		Policy:   &policy.Service{DB: w.school.DB, Now: w.now},
		Software: &software.Service{DB: w.school.DB, Now: w.now, Config: &software.Config{Dir: w.catalog, MaxBytes: 1 << 20, Publishers: publishers}},
	}, Config{CentralURL: w.server.URL, KeyFile: w.keyFile,
		CA: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: trusted.Certificate().Raw})})
	if err != nil {
		w.t.Fatal(err)
	}
	w.t.Cleanup(s.Close)
	return s
}

// join `netschool-admin campus-join` qiladigan ish: juftlash, claim, kalit fayli.
func (w *world) join(name string) (hubID string, key ed25519.PrivateKey, keyFile string) {
	w.t.Helper()
	ctx := context.Background()
	public, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		w.t.Fatal(err)
	}
	spki, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		w.t.Fatal(err)
	}
	pairing, err := w.hubs.CreatePairing(ctx, w.admin, "c", name)
	if err != nil {
		w.t.Fatal(err)
	}
	s := &Central{DB: w.central.DB, Claims: identity.NewThrottle(time.Now)}
	claimed, err := s.Claim(ctx, pairing.Token, base64.RawURLEncoding.EncodeToString(spki), "127.0.0.1", "c")
	if err != nil {
		w.t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		w.t.Fatal(err)
	}
	keyFile = filepath.Join(w.t.TempDir(), "campus.key")
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		w.t.Fatal(err)
	}
	return claimed.HubID, key, keyFile
}

func (w *world) tick() {
	w.t.Helper()
	if state, err := w.s.Tick(context.Background()); state != "ok" {
		w.t.Fatalf("tick %s: %v", state, err)
	}
}

// queue markaz paneli amali.
func (w *world) queue(body string) string {
	w.t.Helper()
	v, err := jsonord.Parse([]byte(body))
	if err != nil {
		w.t.Fatal(err)
	}
	in, ok := parseAction(v)
	if !ok {
		w.t.Fatalf("yaroqsiz amal: %s", body)
	}
	_, out, err := w.hubs.Create(context.Background(), w.admin, "c", w.hubID, rand.Text(), in)
	if err != nil {
		w.t.Fatal(err)
	}
	parsed, _ := jsonord.Parse(out)
	id, _ := parsed.(*jsonord.Obj).Get("id").(string)
	return id
}

func (w *world) action(id string) string {
	return w.one(w.central.DB, `SELECT status || ' ' || coalesce(result->>'code', '-') || ' ' || result_version FROM campus_actions WHERE id = $1`, id)
}

func (w *world) receipt(id string) string {
	return w.one(w.school.DB, `SELECT status || ' ' || coalesce(code, '-') FROM campus_action_receipts WHERE id = $1`, id)
}

func want(t *testing.T, what, got, expected string) {
	t.Helper()
	if got != expected {
		t.Fatalf("%s: %q, kutilgan %q", what, got, expected)
	}
}

func (w *world) devices(n int) (ids []string) {
	now := w.now()
	for range n {
		ids = append(ids, w.school.Device(w.t, w.school.Room, &now))
	}
	return ids
}

func (w *world) reboot() string {
	return w.queue(`{"kind":"power","payload":{"type":"reboot","scope":{"kind":"sites","siteIds":["` + w.school.Site + `"]},"confirmDeviceCount":2}}`)
}

// send maktab hub’i nomidan xom imzoli so‘rov.
func (w *world) send(hubID string, key ed25519.PrivateKey, stamp int64, signed, sent string) int {
	w.t.Helper()
	ts := strconv.FormatInt(stamp, 10)
	req, err := http.NewRequest("POST", w.server.URL+SyncPath, strings.NewReader(sent))
	if err != nil {
		w.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Ns-Hub-Id", hubID)
	req.Header.Set("X-Ns-Timestamp", ts)
	req.Header.Set("X-Ns-Signature", base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, deviceauth.SigningInput("POST", SyncPath, ts, []byte(signed)))))
	res, err := w.server.Client().Do(req)
	if err != nil {
		w.t.Fatal(err)
	}
	defer res.Body.Close()
	io.Copy(io.Discard, res.Body)
	return res.StatusCode
}

const emptySync = `{"snapshot":{"hubVersion":"0","takenAt":"2026-12-09T10:00:00.000Z","sites":[],"rooms":[],"devices":[],"activeLessons":0},"audit":[]}`

func TestSyncSignatureReplayAndOtherHub(t *testing.T) {
	w := newWorld(t)
	stamp := w.now().UnixMilli()
	counter := func() string {
		return w.one(w.central.DB, `SELECT last_signed_ts FROM campus_hubs WHERE id = $1`, w.hubID)
	}
	code := func(what string, got, expected int) {
		t.Helper()
		if got != expected {
			t.Fatalf("%s: HTTP %d, kutilgan %d", what, got, expected)
		}
	}
	code("o‘zgartirilgan tana", w.send(w.hubID, w.key, stamp, emptySync, emptySync+" "), 401)
	want(t, "imzosiz so‘rov hisoblagichni surmaydi", counter(), "")
	code("to‘g‘ri", w.send(w.hubID, w.key, stamp, emptySync, emptySync), 200)
	code("takror", w.send(w.hubID, w.key, stamp, emptySync, emptySync), 401)
	code("eskiroq vaqt", w.send(w.hubID, w.key, stamp-1, emptySync, emptySync), 401)
	code("oynadan tashqari", w.send(w.hubID, w.key, stamp+60_000, emptySync, emptySync), 401)
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	code("begona kalit", w.send(w.hubID, other, stamp+1, emptySync, emptySync), 401)

	// Boshqa hub yetkazilgan amalning natijasini yoza olmaydi.
	w.devices(2)
	w.tick()
	id := w.reboot()
	w.exec(w.central.DB, `UPDATE campus_actions SET status = 'delivered', delivered_at = now() WHERE id = $1`, id)
	secondID, secondKey, _ := w.join("Kampus 3")
	forged := strings.Replace(emptySync, `"audit":[]`, `"audit":[],"actionResults":[{"id":"`+id+`","status":"done","code":null,"summary":{}}]`, 1)
	code("boshqa hub", w.send(secondID, secondKey, w.now().UnixMilli(), forged, forged), 200)
	want(t, "amal o‘zgarmadi", w.action(id), "delivered - 0")

	w.exec(w.central.DB, `UPDATE campus_hubs SET revoked_at = now() WHERE id = $1`, w.hubID)
	code("bekor qilingan", w.send(w.hubID, w.key, w.now().UnixMilli()+2000, emptySync, emptySync), 401)
}

// Markazning juda chuqur javobi hubni yiqitmaydi: tick "failed", sabab central_link.last_error’da.
func TestDeeplyNestedAnswerDoesNotCrash(t *testing.T) {
	w := newWorld(t)
	w.syncAnswer = bytes.Repeat([]byte("["), 8<<20)
	if state, err := w.s.Tick(context.Background()); state != "failed" || err == nil {
		t.Fatalf("%s %v", state, err)
	}
	want(t, "sabab", w.one(w.school.DB, `SELECT last_error FROM central_link`), "central hub answered 200")
}

func TestWrongCentralCAStopsSync(t *testing.T) {
	w := newWorld(t)
	// Boshqa sertifikat (o‘z-o‘zini imzolagan) — CENTRAL_CA dan tashqaridagi markazga hech qanday so‘rov bormaydi.
	wrong := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: selfSigned(t)})
	s, err := NewSchool(SchoolDeps{DB: w.school.DB, Now: w.now, Policy: &policy.Service{DB: w.school.DB}},
		Config{CentralURL: w.server.URL, CA: wrong, KeyFile: w.keyFile})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	state, err := s.Tick(context.Background())
	if state != "failed" || err == nil || !strings.Contains(err.Error(), "certificate") {
		t.Fatalf("%s %v", state, err)
	}
	if w.seen != 0 {
		t.Fatalf("markazga %d ta so‘rov bordi", w.seen)
	}
	if last := w.one(w.school.DB, `SELECT last_error FROM central_link`); !strings.Contains(last, "certificate") {
		t.Fatalf("last_error: %q", last)
	}
}

func TestPowerActionRunsOnceAndReportsLate(t *testing.T) {
	w := newWorld(t)
	w.devices(2)
	w.tick()
	id := w.reboot()
	w.tick() // yetkazildi va bajarildi
	want(t, "receipt", w.receipt(id), "running -")
	want(t, "markaz", w.action(id), "delivered - 0")
	want(t, "centralActor", w.one(w.school.DB,
		`SELECT details->'centralActor'->>'id' FROM audit_events WHERE action = 'power.request'`), w.central.Admin)
	want(t, "xizmat foydalanuvchisi", w.one(w.school.DB,
		`SELECT u.username || ' ' || (u.disabled_at IS NOT NULL) FROM audit_events a JOIN users u ON u.id = a.actor_user_id WHERE a.action = 'power.request'`),
		"_central true")

	// Javob yo‘qolsa markaz amalni qayta beradi: ikkinchi quvvat amali bo‘lmaydi.
	w.exec(w.central.DB, `UPDATE campus_actions SET result = NULL WHERE id = $1`, id)
	w.exec(w.school.DB, `DELETE FROM campus_action_receipts WHERE id = $1`, id)
	w.tick()
	w.tick()
	want(t, "bitta quvvat amali", w.one(w.school.DB, `SELECT count(*) FROM power_actions`), "1")
	want(t, "oraliq natija", w.one(w.central.DB, `SELECT status || ' ' || (result->'summary'->>'total') FROM campus_actions WHERE id = $1`, id), "delivered 2")

	// Markazda javobsiz deb yopilgandan keyin kelgan natija ham qabul qilinadi.
	w.exec(w.central.DB, `UPDATE campus_actions SET status = 'expired', result = '{"code":"no_answer","summary":{}}' WHERE id = $1`, id)
	w.exec(w.school.DB, `UPDATE power_action_targets SET status = 'succeeded', reason = NULL`)
	w.exec(w.school.DB, `UPDATE power_actions SET status = 'completed', completed_at = now()`)
	w.tick()
	want(t, "yakun", w.action(id), "done - 0")
	want(t, "yuborilgan", w.one(w.school.DB, `SELECT reported_at IS NOT NULL FROM campus_action_receipts WHERE id = $1`, id), "true")
	want(t, "markaz auditi", w.one(w.central.DB, `SELECT count(*) FROM audit_events WHERE action = 'campus.action_result'`), "1")
	want(t, "kursor", w.one(w.school.DB, `SELECT audit_cursor_id IS NOT NULL FROM central_link`), "true")
	want(t, "markaz nusxasi", w.one(w.central.DB, `SELECT count(*) > 0 FROM campus_audit_events WHERE action = 'power.request'`), "true")
}

func TestCampusRefusesUnknownAndExpiredActions(t *testing.T) {
	w := newWorld(t)
	w.devices(2)
	w.tick()
	unknown := w.reboot()
	w.exec(w.central.DB, `UPDATE campus_actions SET payload = '{"command":"rm -rf /"}' WHERE id = $1`, unknown)
	w.tick()
	want(t, "noma’lum tur", w.receipt(unknown), "rejected unsupported_action")

	// Muddati o‘tgan amal (markaz bunaqasini bermaydi; kampus baribir o‘zi tekshiradi).
	payload, err := jsonord.Parse([]byte(`{"type":"reboot","scope":{"kind":"sites","siteIds":["` + w.school.Site + `"]},"confirmDeviceCount":2}`))
	if err != nil {
		t.Fatal(err)
	}
	const expired = "0197a000-0000-7000-8000-000000000001"
	if err := w.s.run(context.Background(), delivered{ID: expired, Kind: "power", Payload: payload,
		RequestedBy: requester{ID: w.central.Admin, Name: "admin"}, ExpiresAt: iso(w.now().Add(-time.Minute))}); err != nil {
		t.Fatal(err)
	}
	want(t, "muddati o‘tgan", w.receipt(expired), "rejected expired")

	// Markaz bera olmaydigan tur: hubda hech narsa bajarilmaydi.
	const shell = "0197a000-0000-7000-8000-000000000002"
	if err := w.s.run(context.Background(), delivered{ID: shell, Kind: "shell", Payload: payload,
		RequestedBy: requester{ID: w.central.Admin, Name: "admin"}, ExpiresAt: iso(w.now().Add(time.Hour))}); err != nil {
		t.Fatal(err)
	}
	want(t, "shell", w.receipt(shell), "rejected unsupported_action")
	want(t, "quvvat amali yo‘q", w.one(w.school.DB, `SELECT count(*) FROM power_actions`), "0")
	want(t, "rad auditi", w.one(w.school.DB, `SELECT count(*) FROM audit_events WHERE action = 'campus.central_action_rejected' AND result = 'denied'`), "3")
}

// Claim sessiyasiz: bitta IP daqiqasiga 30 urinishdan keyin 429 (Nest LoginThrottle bilan bir xil).
func TestClaimThrottle(t *testing.T) {
	c := testdb.NewClassroom(t)
	s := &Central{DB: c.DB, Claims: identity.NewThrottle(time.Now)}
	claim := func() error {
		_, err := s.Claim(context.Background(), strings.Repeat("x", 43), "AAAA", "10.0.0.1", "c")
		return err
	}
	for i := range 30 {
		if err := claim(); err == nil || errors.Is(err, httpx.RateLimited) {
			t.Fatalf("%d-urinish: %v", i+1, err)
		}
	}
	if err := claim(); !errors.Is(err, httpx.RateLimited) {
		t.Fatalf("31-urinish: %v", err)
	}
}

// software sinxronlangan bitta Windows kompyuter va markaz katalogidagi bitta paket.
func (w *world) software() (device string, pkg *software.Package, content []byte, install func() string) {
	w.t.Helper()
	device = w.devices(1)[0]
	w.exec(w.school.DB, `UPDATE devices SET helper_public_key = 'h' WHERE id = $1`, device)
	w.exec(w.school.DB, `INSERT INTO device_capabilities (device_id, organization_id, report, reported_at)
		VALUES ($1, $2, '{"os":"windows","architecture":"x64","capabilities":{}}', now())`, device, w.school.Org)
	w.tick()
	central := &software.Service{DB: w.central.DB, Config: &software.Config{Dir: w.packages, MaxBytes: 1 << 20, Publishers: publishers}}
	content = append([]byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}, []byte("paket")...)
	pkg, err := central.Upload(context.Background(), w.admin, "c", software.Meta{Name: "7-Zip", Version: "1", FileName: "app.msi"}, bytes.NewReader(content))
	if err != nil {
		w.t.Fatal(err)
	}
	install = func() string {
		return w.queue(`{"kind":"software","payload":{"type":"install","packageId":"` + pkg.ID + `","scope":{"kind":"devices","deviceIds":["` +
			device + `"]},"batchSize":1,"confirmDeviceCount":1}}`)
	}
	return device, pkg, content, install
}

// Yuklash davomida xuddi shu fayl katalogga tushsa (qulf o‘tgan boshqa nusxa yoki admin), mavjud paket ishlatiladi:
// aks holda markazga "rejected" ketadi, hubda esa o‘rnatish yurib turadi.
func TestPackageAddedDuringDownload(t *testing.T) {
	w := newWorld(t)
	_, _, content, install := w.software()
	local := &software.Service{DB: w.school.DB, Now: w.now, Config: &software.Config{Dir: w.catalog, MaxBytes: 1 << 20, Publishers: publishers}}
	admin := &access.Actor{UserID: w.school.Admin, OrganizationID: w.school.Org,
		Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: w.school.Org}}}
	var once sync.Once
	w.onDownload = func() {
		once.Do(func() {
			if _, err := local.Upload(context.Background(), admin, "c", software.Meta{Name: "7-Zip", Version: "1", FileName: "app.msi"}, bytes.NewReader(content)); err != nil {
				t.Error(err)
			}
		})
	}
	id := install()
	w.tick()
	w.s.wait.Wait()
	want(t, "amal", w.receipt(id), "running -")
	want(t, "bitta paket", w.one(w.school.DB, `SELECT count(*) FROM software_packages`), "1")
	want(t, "bitta rollout", w.one(w.school.DB, `SELECT count(*) FROM software_actions`), "1")
}

func TestSoftwareDownloadFailures(t *testing.T) {
	w := newWorld(t)
	_, pkg, content, install := w.software()
	file := software.PackageFile(w.packages, pkg.SHA256, "msi")
	rows := func() { w.tick(); w.s.wait.Wait() }
	clean := func() {
		t.Helper()
		if left, _ := filepath.Glob(filepath.Join(w.catalog, ".*")); len(left) > 0 {
			t.Fatalf("vaqtinchalik fayl qoldi: %v", left)
		}
		want(t, "katalogga tushmadi", w.one(w.school.DB, `SELECT count(*) FROM software_packages`), "0")
	}

	// Yo‘lda buzilgan paket (hajm bir xil, mazmun boshqa).
	if err := os.WriteFile(file, append(content[:len(content)-1:len(content)-1], 'X'), 0o644); err != nil {
		t.Fatal(err)
	}
	corrupt := install()
	rows()
	want(t, "buzilgan", w.receipt(corrupt), "failed hash_mismatch")
	clean()
	rows()
	want(t, "markazga", w.action(corrupt), "failed hash_mismatch 2")

	// Markaz bu hub’ga bermaydi.
	denied := install()
	w.tick()
	w.s.wait.Wait()
	w.exec(w.school.DB, `UPDATE campus_action_receipts SET status = 'running', code = NULL WHERE id = $1`, denied)
	w.exec(w.central.DB, `UPDATE campus_actions SET status = 'cancelled', created_at = now() - interval '2 days' WHERE kind = 'software'`)
	rows()
	want(t, "rad etilgan yuklash", w.receipt(denied), "failed download_denied")
	clean()

	// Vaqtinchalik xato qayta uriniladi, 24 soatdan keyin amal yopiladi.
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	lost := install()
	rows()
	want(t, "qayta urinadi", w.receipt(lost), "running -")
	w.later(25 * time.Hour)
	rows()
	want(t, "voz kechildi", w.receipt(lost), "failed download_failed")
	clean()

	// To‘g‘ri paket: katalog va bitta rollout.
	if err := os.WriteFile(file, content, 0o644); err != nil {
		t.Fatal(err)
	}
	good := install()
	rows()
	rows()
	want(t, "rollout", w.one(w.school.DB, `SELECT count(*) FROM software_actions`), "1")
	want(t, "katalog", w.one(w.school.DB, `SELECT sha256 FROM software_packages`), pkg.SHA256)
	sum := sha256.Sum256(content)
	want(t, "sha", pkg.SHA256, hex.EncodeToString(sum[:]))
	want(t, "amal", w.receipt(good), "running -")

	// Rollout yakuni, keyin kechikkan helper natijasi: markazda yangiroq sonlar, holat o‘sha.
	central2 := func() string {
		return w.one(w.central.DB, `SELECT status || ' ' || (result->'summary'->>'done') || '/' || (result->'summary'->>'failed') FROM campus_actions WHERE id = $1`, good)
	}
	w.exec(w.school.DB, `UPDATE software_action_targets SET status = 'failed', finished_at = now(), updated_at = now()`)
	w.exec(w.school.DB, `UPDATE software_actions SET status = 'completed'`)
	rows()
	want(t, "yakun", central2(), "done 0/1")
	w.exec(w.school.DB, `UPDATE software_action_targets SET status = 'done'`)
	// software.Report kech natijada shunday belgilaydi.
	w.exec(w.school.DB, `UPDATE campus_action_receipts SET needs_refresh = true, result_version = result_version + 1 WHERE id = $1`, good)
	rows()
	want(t, "kech natija", central2(), "done 1/0")
}

// selfSigned CA o‘rnida boshqa o‘z-o‘zini imzolagan sertifikat.
func selfSigned(t *testing.T) []byte {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "boshqa"}, IsCA: true,
		BasicConstraintsValid: true, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, public, private)
	if err != nil {
		t.Fatal(err)
	}
	return der
}
