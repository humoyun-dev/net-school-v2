package software

import (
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
