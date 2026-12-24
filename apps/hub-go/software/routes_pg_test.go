package software

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

type deadlines struct {
	*httptest.ResponseRecorder
	write time.Time
}

func (d *deadlines) SetWriteDeadline(t time.Time) error { d.write = t; return nil }

// Helper bitta paketga 2 soat beradi (native/helper downloadTimeout), Range bilan davom ettirish yo‘q: server yozish muddati
// undan qisqa bo‘lsa sekin tarmoqda paket hech qachon to‘liq yetmaydi.
func TestPackageDownloadOutlastsHelperBudget(t *testing.T) {
	c := testdb.NewClassroom(t)
	device := c.Device(t, c.Room, nil)
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	content := []byte("paket baytlari")
	sum := sha256.Sum256(content)
	sha := hex.EncodeToString(sum[:])
	dir := t.TempDir()
	if err := os.WriteFile(PackageFile(dir, sha, "msi"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := c.DB.Exec(`UPDATE devices SET helper_public_key = $2 WHERE id = $1`, device, base64.RawURLEncoding.EncodeToString(der)); err != nil {
		t.Fatal(err)
	}
	if _, err := c.DB.Exec(`WITH p AS (INSERT INTO software_packages (organization_id, name, version, file_name, size, sha256, created_by, created_at)
			VALUES ($1, 'p', '1', 'p.msi', $2, $3, $4, now()) RETURNING id),
		a AS (INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
			SELECT $1, id, 'install', '{}', '[]', 1, 'running', $4, now(), now() FROM p RETURNING id)
		INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, updated_at)
			SELECT id, $5, $1, $6, 0, 'pending', now() FROM a`, c.Org, len(content), sha, c.Admin, device, c.Site); err != nil {
		t.Fatal(err)
	}

	path := "/api/v1/device/helper/packages/" + sha
	stamp := strconv.FormatInt(time.Now().UnixMilli(), 10)
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.Header.Set("X-Ns-Device-Id", device)
	r.Header.Set("X-Ns-Timestamp", stamp)
	r.Header.Set("X-Ns-Signer", "helper")
	r.Header.Set("X-Ns-Signature", base64.RawURLEncoding.EncodeToString(ed25519.Sign(private,
		fmt.Appendf(nil, "NSDEV1\nGET\n%s\n%s\n%x", path, stamp, sha256.Sum256(nil)))))
	w := &deadlines{ResponseRecorder: httptest.NewRecorder()}
	start := time.Now()
	httpx.Mux(c.DB, "https://hub", Routes(Deps{DB: c.DB, Config: &Config{Dir: dir}}), nil).ServeHTTP(w, r)
	if w.Code != http.StatusOK || w.Body.String() != string(content) {
		t.Fatal(w.Code, w.Body.String())
	}
	if window := w.write.Sub(start); window < 2*time.Hour {
		t.Fatalf("yozish muddati %v, kamida 2 soat kerak", window)
	}
}

// Yangilanish mijozni qayta ishga tushiradi: imtihon yozuvi yoqiq ekan helper’ga berilmaydi, o‘chirilgach beriladi.
func TestFetchHoldsUpdateDuringExam(t *testing.T) {
	c := testdb.NewClassroom(t)
	device := deviceauth.Device{ID: c.Device(t, c.Room, nil), OrganizationID: c.Org, SiteID: c.Site}
	if _, err := c.DB.Exec(`WITH p AS (INSERT INTO software_packages (organization_id, name, version, format, file_name, size, sha256, created_by, created_at)
			VALUES ($1, 'NetSchool', '2', 'nsu', 'p.nsu', 1, 'sha', $2, now()) RETURNING id),
		a AS (INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
			SELECT $1, id, 'update', '{}', '[]', 1, 'running', $2, now(), now() FROM p RETURNING id)
		INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, updated_at)
			SELECT id, $3, $1, $4, 0, 'pending', now() FROM a`, c.Org, c.Admin, device.ID, c.Site); err != nil {
		t.Fatal(err)
	}
	if _, err := c.DB.Exec(`INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, now(), $4)`,
		device.ID, c.Org, c.Site, c.Admin); err != nil {
		t.Fatal(err)
	}
	s := &Service{DB: c.DB}
	if got, err := s.Fetch(t.Context(), device); err != nil || got != nil {
		t.Fatalf("imtihonda berildi: %+v %v", got, err)
	}
	if _, err := c.DB.Exec(`UPDATE device_recordings SET disabled_at = now()`); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Fetch(t.Context(), device); err != nil || got == nil || got.Type != "update" {
		t.Fatalf("imtihondan keyin: %+v %v", got, err)
	}
}

// Imtihon jadvalsiz: qo‘lda o‘chirilguncha turadi. Bitta unutilgan kompyuter qolgan maktabni yangilanishsiz qoldirmasin.
func TestExamHeldComputersDoNotHoldBackLaterBatches(t *testing.T) {
	c := testdb.NewClassroom(t)
	var action string
	if err := c.DB.QueryRow(`WITH p AS (INSERT INTO software_packages (organization_id, name, version, format, file_name, size, sha256, created_by, created_at)
			VALUES ($1, 'NetSchool', '2', 'nsu', 'p.nsu', 1, 'sha', $2, now()) RETURNING id)
		INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
			SELECT $1, id, 'update', '{}', '[]', 2, 'running', $2, now(), now() FROM p RETURNING id`, c.Org, c.Admin).Scan(&action); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := c.DB.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	var ids []string
	for i := range 6 {
		id := c.Device(t, c.Room, nil)
		status, released := "queued", any(nil)
		if i < 2 {
			status, released = "pending", now
		}
		exec(`INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, released_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, now())`, action, id, c.Org, c.Site, i/2, status, released)
		ids = append(ids, id)
	}
	exam := func(i int) {
		t.Helper()
		exec(`INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, now(), $4)`, ids[i], c.Org, c.Site, c.Admin)
	}
	expect := func(name, want string) {
		t.Helper()
		now = now.Add(time.Minute)
		if err := AdvanceAll(t.Context(), c.DB, now); err != nil {
			t.Fatal(err)
		}
		var got string
		if err := c.DB.QueryRow(`SELECT a.status || ':' || string_agg(t.status, ',' ORDER BY t.batch, t.status) FROM software_actions a
			JOIN software_action_targets t ON t.action_id = a.id WHERE a.id = $1 GROUP BY a.status`, action).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: %q %v, kutilgan %q", name, got, err, want)
		}
	}
	exam(0)
	expect("ikkinchisi hali javob bermagan", "running:pending,pending,queued,queued,queued,queued")
	exam(1)
	expect("birinchi partiya butunlay imtihonda", "running:pending,pending,queued,queued,queued,queued")
	// Paketni imtihon yoqilishidan oldin olgan: o‘rnatmaydi ham, javob ham bermaydi. Bir soatdan keyin ham "to‘xtatildi" emas.
	exec(`UPDATE software_action_targets SET fetched_at = $2 WHERE action_id = $1 AND batch = 0`, action, now)
	now = now.Add(2 * time.Hour)
	expect("paketni olgach imtihonga tushgan", "running:pending,pending,queued,queued,queued,queued")
	exec(`UPDATE device_recordings SET disabled_at = now() WHERE device_id = ANY($1)`, []string{ids[0], ids[1]})
	expect("imtihon tugadi, endi o‘rnatadi", "running:pending,pending,queued,queued,queued,queued")
	exam(0)
	exec(`UPDATE software_action_targets SET status = 'done' WHERE device_id = $1`, ids[1])
	expect("bittasi o‘rnatdi, bittasi imtihonda", "running:done,pending,pending,pending,queued,queued")
	// Hozirgina olgan kompyuter o‘rnatayotgan bo‘lishi mumkin: natijasi (yiqilsa ham) shu partiyada sanalsin.
	exec(`UPDATE software_action_targets SET fetched_at = $2 WHERE action_id = $1 AND batch = 1`, action, now)
	exam(2)
	exam(3)
	expect("keyingi partiya o‘rnatayotganda imtihon yoqildi", "running:done,pending,pending,pending,queued,queued")
	now = now.Add(fetchWait)
	expect("keyingi partiya butunlay imtihonda", "running:done,pending,pending,pending,pending,pending")
}

// Fayl nomi SHA-256: tozalash o‘chirayotgan eski fayl shu paytda qayta yuklansa, yangi nusxa ham o‘chib ketardi.
func TestUploadWaitsForPackagePurge(t *testing.T) {
	c := testdb.NewClassroom(t)
	dir := t.TempDir()
	s := &Service{DB: c.DB, Config: &Config{Dir: dir, MaxBytes: 1000}}
	admin := &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: c.Org}}}
	content := append([]byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}, "paket"...)
	file := PackageFile(dir, fmt.Sprintf("%x", sha256.Sum256(content)), "msi")

	purge, err := c.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer purge.Rollback()
	if _, err := purge.Exec(`SELECT pg_advisory_xact_lock($1)`, packagesLock); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := s.Upload(t.Context(), admin, "c", Meta{Name: "a", Version: "1", FileName: "a.msi"}, bytes.NewReader(content))
		done <- err
	}()
	select {
	case err := <-done:
		t.Fatalf("tozalash tugashini kutmadi: %v", err)
	case <-time.After(500 * time.Millisecond):
	}
	if _, err := os.Stat(file); err == nil {
		t.Fatal("fayl tozalash tugamasdan joyiga qo‘yildi")
	}
	purge.Rollback()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatal(err)
	}
}
