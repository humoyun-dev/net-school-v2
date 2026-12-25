package software

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

func TestReleasesUpdateComputersByThemselves(t *testing.T) {
	c := testdb.NewClassroom(t)
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	now, dir := time.Now().UTC().Truncate(time.Millisecond), t.TempDir()
	put := func(name, version string, sequence int, key ed25519.PrivateKey) {
		t.Helper()
		zip := []byte("zip " + version)
		manifest := fmt.Sprintf(`{"purpose":"netschool-companion-update","version":"%s","sequence":%d,"arch":"amd64","size":%d,"sha256":"%x"}`,
			version, sequence, len(zip), sha256.Sum256(zip))
		body := "NSUPDATE1\n" + manifest + "\n" + base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(manifest))) + "\n" + string(zip)
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := c.DB.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	device := func(name, version string, seen time.Time) string {
		t.Helper()
		id := c.Device(t, c.Room, nil)
		exec(`UPDATE devices SET hostname = $2, helper_public_key = $1, helper_status_at = $3, helper_status = jsonb_build_object('version', $4::text,
			'features', '["software","update","legacy:none"]'::jsonb, 'policy', 'off', 'companion', 'running', 'hook', 'off', 'cad', 'unavailable', 'processGuard', 'off')
			WHERE id = $1`, id, name, seen, version)
		exec(`INSERT INTO device_capabilities (device_id, organization_id, report, reported_at) VALUES ($1, $3, '{"os":"windows","architecture":"x64"}', $2)`, id, seen, c.Org)
		return id
	}
	r := &Releases{Service: Service{DB: c.DB, Config: &Config{Dir: t.TempDir(), MaxBytes: 1 << 20, UpdateKey: base64.StdEncoding.EncodeToString(pub)}}, Dir: dir}
	expect := func(name, want string) {
		t.Helper()
		if err := r.Tick(t.Context(), now); err != nil {
			t.Fatal(name, err)
		}
		var got string
		if err := c.DB.QueryRow(`SELECT coalesce(string_agg(d.hostname || '=' || p.version || ':' || x.status, ' ' ORDER BY d.hostname, p.version, x.status), '')
			FROM software_action_targets x JOIN devices d ON d.id = x.device_id JOIN software_actions a ON a.id = x.action_id
			JOIN software_packages p ON p.id = a.package_id`).Scan(&got); err != nil || got != want {
			t.Fatalf("%s:\n %q %v, kutilgan\n %q", name, got, err, want)
		}
	}
	finish := func(id, status string) {
		t.Helper()
		exec(`UPDATE software_action_targets SET status = $2 WHERE device_id = $1 AND status = 'pending'`, id, status)
		if err := AdvanceAll(t.Context(), c.DB, now); err != nil {
			t.Fatal(err)
		}
	}

	a := device("a", "0.9.9", now)
	b := device("b", "0.9.9", now.Add(-time.Hour)) // o‘chiq
	device("c", "0.9.11", now)                     // relizdan yangi
	exam := device("d", "0.9.9", now)
	exec(`INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, now(), $4)`, exam, c.Org, c.Site, c.Admin)

	golang := device("g", "4a4a8e3.1796720987", now) // eski Go mijoz: .NET paketini o‘rnata olmaydi
	exec(`UPDATE devices SET helper_status = jsonb_set(helper_status, '{features}', '["software","update"]') WHERE id = $1`, golang)
	if err := os.Symlink("yo‘q", filepath.Join(dir, "osilgan.nsu")); err != nil {
		t.Fatal(err)
	}

	expect("bo‘sh papka", "")
	_, stranger, _ := ed25519.GenerateKey(nil)
	put("begona.nsu", "0.9.99", 99, stranger)
	expect("begona imzo", "")
	put("eski.nsu", "0.9.8", 8, key)
	put("yangi.nsu", "0.9.10", 10, key)
	expect("faqat yoqiq, bo‘sh va eskisi", "a=0.9.10:pending")
	expect("takrorlanmaydi", "a=0.9.10:pending")
	var audit string
	if err := c.DB.QueryRow(`SELECT string_agg(action || ':' || (details->>'automatic'), ' ' ORDER BY action) FROM audit_events`).Scan(&audit); err != nil ||
		audit != "software.package_upload:true software.request:true" {
		t.Fatal(audit, err)
	}

	exec(`UPDATE devices SET helper_status_at = $2 WHERE id = $1`, b, now)
	expect("yoqilgach", "a=0.9.10:pending b=0.9.10:pending")
	exec(`UPDATE device_recordings SET disabled_at = now()`)
	expect("imtihon tugagach", "a=0.9.10:pending b=0.9.10:pending d=0.9.10:pending")
	finish(b, "expired")
	expect("muddati o‘tgani qayta beriladi", "a=0.9.10:pending b=0.9.10:expired b=0.9.10:pending d=0.9.10:pending")
	for _, id := range []string{a, b, exam} {
		finish(id, "done")
		exec(`UPDATE devices SET helper_status = helper_status || '{"version":"0.9.10"}' WHERE id = $1`, id)
	}

	// Ko‘p kompyuter: isbotlanmagan reliz bir vaqtda pilotSize tadan ortiq emas, muvaffaqiyat bilan kengayadi, jim qolgani yiqilgan sanaladi.
	exec(`UPDATE devices SET helper_status_at = $1`, now.Add(-time.Hour))
	for i := range 30 {
		device(fmt.Sprintf("e%02d", i), "0.9.9", now)
	}
	count := func(name, version, want string) {
		t.Helper()
		if err := r.Tick(t.Context(), now); err != nil {
			t.Fatal(name, err)
		}
		var got string
		if err := c.DB.QueryRow(`SELECT coalesce(string_agg(status || '=' || n, ' ' ORDER BY status), '') FROM (SELECT x.status, count(*) n FROM software_action_targets x
			JOIN software_actions a ON a.id = x.action_id JOIN software_packages p ON p.id = a.package_id WHERE p.version = $1 GROUP BY 1) s`, version).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: %q %v, kutilgan %q", name, got, err, want)
		}
	}
	settle := func(status string, n int) {
		t.Helper()
		exec(`UPDATE software_action_targets SET status = $1 WHERE (action_id, device_id) IN (SELECT action_id, device_id FROM software_action_targets
			WHERE status = 'pending' LIMIT $2)`, status, n)
	}
	later := func(d time.Duration) {
		now = now.Add(d)
		exec(`UPDATE devices SET helper_status_at = $1 WHERE hostname LIKE 'e%'`, now)
	}
	put("buzuq.nsu", "0.9.12", 12, key)
	count("birinchi guruh", "0.9.12", "pending=5")
	count("natija kutiladi", "0.9.12", "pending=5")
	settle("failed", 1)
	count("bitta xato hammasini to‘xtatmaydi, lekin toraytiradi", "0.9.12", "failed=1 pending=4")
	exec(`UPDATE software_action_targets SET fetched_at = $1 WHERE status = 'pending'`, now)
	later(resultWait)
	count("paketni olib jim qolganlar yiqilgan sanaladi", "0.9.12", "failed=1 pending=4")
	settle("done", 4)
	count("kech kelgan natija to‘g‘rilaydi", "0.9.12", "done=4 failed=1 pending=8")

	put("tuzatilgan.nsu", "0.9.13", 13, key)
	count("yangi reliz oldingisini o‘rnatayotganlarga tegmaydi", "0.9.13", "pending=5")
	settle("cancelled", 100)
	exec(`UPDATE software_actions SET status = 'cancelled' WHERE status = 'running'`)
	count("bekor qilingan", "0.9.13", "cancelled=5")
	// Bekor qilingach katalogdan olinib, panelda qayta yuklangan o‘sha fayl ham o‘zi tarqalmaydi.
	exec(`WITH old AS (UPDATE software_packages SET retired_at = now() WHERE version = '0.9.13' RETURNING *)
		INSERT INTO software_packages (organization_id, name, version, file_name, size, sha256, os, arch, format, created_by, created_at)
		SELECT organization_id, name, version, file_name, size, sha256, os, arch, format, created_by, now() FROM old`)
	count("qayta yuklangan", "0.9.13", "cancelled=5")
}

func TestNewer(t *testing.T) {
	for _, c := range []struct {
		offered, installed string
		want               bool
	}{{"0.9.10", "0.9.9", true}, {"0.9.9", "0.9.10", false}, {"0.9.9", "0.9.9", false}, {"0.9.20", "4a4a8e3.1796720987", true}, {"1.0", "1.0", false}} {
		if got := newer(c.offered, c.installed); got != c.want {
			t.Errorf("%s ustiga %s: %v", c.installed, c.offered, got)
		}
	}
}
