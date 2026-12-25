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
			'features', '["software","update"]'::jsonb, 'policy', 'off', 'companion', 'running', 'hook', 'off', 'cad', 'unavailable', 'processGuard', 'off')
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
	expect("birinchi guruh natijasi kutiladi", "a=0.9.10:pending")
	finish(a, "done")
	expect("yoqilgan kompyuter ham oladi", "a=0.9.10:done b=0.9.10:pending")
	exec(`UPDATE device_recordings SET disabled_at = now()`)
	expect("imtihon tugagach", "a=0.9.10:done b=0.9.10:pending d=0.9.10:pending")
	finish(b, "expired")
	expect("muddati o‘tgani qayta beriladi", "a=0.9.10:done b=0.9.10:expired b=0.9.10:pending d=0.9.10:pending")

	// Buzuq reliz: birinchi guruhda yiqildi, qolganlariga bormaydi; tuzatilgani boradi.
	finish(b, "done")
	finish(exam, "done")
	exec(`UPDATE devices SET helper_status = helper_status || '{"version":"0.9.10"}' WHERE id <> ALL($1::uuid[])`, "{"+b+","+exam+"}")
	exec(`UPDATE devices SET helper_status_at = $2 WHERE id <> $1`, a, now.Add(-time.Hour))
	put("buzuq.nsu", "0.9.12", 12, key)
	expect("yangi reliz", "a=0.9.10:done a=0.9.12:pending b=0.9.10:done b=0.9.10:expired d=0.9.10:done")
	finish(a, "failed")
	exec(`UPDATE devices SET helper_status_at = $1`, now)
	expect("yiqilgan reliz to‘xtaydi", "a=0.9.10:done a=0.9.12:failed b=0.9.10:done b=0.9.10:expired d=0.9.10:done")
	exec(`UPDATE devices SET helper_status_at = $2 WHERE id <> $1`, a, now.Add(-time.Hour))
	put("tuzatilgan.nsu", "0.9.13", 13, key)
	expect("tuzatilgani boradi", "a=0.9.10:done a=0.9.12:failed a=0.9.13:pending b=0.9.10:done b=0.9.10:expired d=0.9.10:done")

	// Administrator bekor qilgan reliz qayta berilmaydi.
	exec(`UPDATE software_action_targets SET status = 'cancelled' WHERE status = 'pending'`)
	exec(`UPDATE software_actions SET status = 'cancelled' WHERE status = 'running'`)
	exec(`UPDATE devices SET helper_status_at = $1`, now)
	expect("bekor qilingan", "a=0.9.10:done a=0.9.12:failed a=0.9.13:cancelled b=0.9.10:done b=0.9.10:expired d=0.9.10:done")

	// Isbotlanmagan reliz avval pilotSize kompyuterga.
	for i := range 4 {
		device(fmt.Sprint("e", i), "0.9.9", now)
	}
	put("keyingi.nsu", "0.9.14", 14, key)
	if err := r.Tick(t.Context(), now); err != nil {
		t.Fatal(err)
	}
	var offered int
	if err := c.DB.QueryRow(`SELECT count(*) FROM software_action_targets x JOIN software_actions a ON a.id = x.action_id
		JOIN software_packages p ON p.id = a.package_id WHERE p.version = '0.9.14'`).Scan(&offered); err != nil || offered != pilotSize {
		t.Fatal("birinchi guruh", offered, err)
	}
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
