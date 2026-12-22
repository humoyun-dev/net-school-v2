package main

// apps/api/test/cli.test.ts holatlari Go buyruqlari bilan (NestJS bilan yonma-yon solishtirish
// apps/api/test/migration/go-cli.e2e.ts da).

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/campus"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

type agents struct {
	groups []string
	err    error
}

func (a *agents) Installer(_ context.Context, group, arch string) (string, []byte, error) {
	if a.err != nil {
		return "", nil, a.err
	}
	a.groups = append(a.groups, group)
	return "mesh//g1", []byte("MZ agent " + arch), nil
}

type harness struct {
	t   *testing.T
	env cliEnv
	out bytes.Buffer
}

func newHarness(t *testing.T) *harness {
	h := &harness{t: t}
	h.env = cliEnv{db: testdb.New(t), migrations: testdb.DrizzleDir(t), stdout: &h.out, meshAgents: &agents{}}
	return h
}

// cli chiqishni tozalab buyruqni bajaradi.
func (h *harness) cli(args ...string) int {
	h.t.Helper()
	h.out.Reset()
	code, err := execute(h.t.Context(), args, h.env)
	if err != nil {
		h.t.Fatalf("%v: %v", args, err)
	}
	return code
}

func (h *harness) value(query string, args ...any) string {
	h.t.Helper()
	var v sql.NullString
	if err := h.env.db.QueryRow(query, args...).Scan(&v); err != nil {
		h.t.Fatalf("%s: %v", query, err)
	}
	if !v.Valid {
		return "<null>"
	}
	return v.String
}

func (h *harness) password() string {
	m := regexp.MustCompile(`password: (\S+)`).FindStringSubmatch(h.out.String())
	if m == nil {
		h.t.Fatalf("parol chiqmadi: %q", h.out.String())
	}
	return m[1]
}

func (h *harness) seed() (org, site, teacher string) {
	h.t.Helper()
	org = h.value(`INSERT INTO organizations (name) VALUES ('Maktab 1') RETURNING id`)
	site = h.value(`INSERT INTO sites (organization_id, name) VALUES ($1, 'Maktab 1 bino A') RETURNING id`, org)
	teacher = h.value(`INSERT INTO users (organization_id, username, display_name, password_hash) VALUES ($1, 'teacher1', 'T', 'x') RETURNING id`, org)
	return org, site, teacher
}

func TestMigrateAppliesAndIsIdempotent(t *testing.T) {
	var out bytes.Buffer
	env := cliEnv{db: testdb.Empty(t), migrations: testdb.DrizzleDir(t), stdout: &out}
	for range 2 {
		out.Reset()
		if code, err := execute(t.Context(), []string{"migrate"}, env); code != 0 || err != nil || out.String() != "migrations applied\n" {
			t.Fatalf("%d %v %q", code, err, out.String())
		}
	}
	var n int
	if err := env.db.QueryRow(`SELECT count(*) FROM organizations`).Scan(&n); err != nil {
		t.Fatal(err)
	}
}

// Har buyruqdan oldin migratsiya (run.ts): papka yo‘q bo‘lsa xato, jim o‘tib ketmaydi.
func TestEveryCommandMigratesFirst(t *testing.T) {
	var out bytes.Buffer
	db := testdb.Empty(t)
	for _, dir := range []string{"", t.TempDir()} {
		if code, err := execute(t.Context(), []string{"migrate"}, cliEnv{db: db, migrations: dir, stdout: &out}); code != 1 || err == nil {
			t.Fatalf("%q: %d %v", dir, code, err)
		}
	}
	if code, err := execute(t.Context(), []string{"frobnicate"}, cliEnv{db: db, migrations: testdb.DrizzleDir(t), stdout: &out}); code != 1 || err != nil {
		t.Fatal(code, err)
	}
	if _, err := db.Exec(`SELECT 1 FROM users`); err != nil {
		t.Fatalf("noma’lum buyruq ham avval migratsiya qiladi: %v", err)
	}
	if !strings.HasPrefix(out.String(), "usage: netschool-admin <command>\n  migrate\n") {
		t.Fatalf("%q", out.String())
	}
}

func TestBootstrap(t *testing.T) {
	h := newHarness(t)
	for _, args := range [][]string{
		{"bootstrap", "--org", "A", "--site", "S", "--admin", "Bad Name"},
		{"bootstrap", "--org", "A", "--site", "S"},
		{"bootstrap", "--org", "", "--site", "S", "--admin", "admin"},
	} {
		if code := h.cli(args...); code != 1 || !strings.HasPrefix(h.out.String(), "usage: netschool-admin bootstrap ") {
			t.Fatalf("%v: %d %q", args, code, h.out.String())
		}
	}
	if code := h.cli("bootstrap", "--org", "Maktab 7", "--site=Asosiy bino", "--admin", "admin"); code != 0 {
		t.Fatal(code, h.out.String())
	}
	password := h.password()
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{20}$`).MatchString(password) {
		t.Fatalf("parol shakli: %d belgi", len(password))
	}
	if want := "admin: admin\npassword: " + password + "\n(parol faqat shu yerda ko'rsatiladi; birinchi kirishda almashtiriladi)\n"; h.out.String() != want {
		t.Fatalf("%q", h.out.String())
	}
	row := h.value(`SELECT concat_ws('|', o.name, s.name, u.username, u.display_name, u.must_change_password, r.role, coalesce(r.site_id::text, '-'))
		FROM users u JOIN organizations o ON o.id = u.organization_id JOIN sites s ON s.organization_id = o.id
		JOIN role_assignments r ON r.user_id = u.id`)
	if row != "Maktab 7|Asosiy bino|admin|admin|t|school_admin|-" {
		t.Fatal(row)
	}
	if !identity.VerifyPassword(password, h.value(`SELECT password_hash FROM users`)) {
		t.Fatal("parol xeshi mos emas")
	}
	// Ikkinchi marta rad etiladi va parol chiqmaydi.
	if code := h.cli("bootstrap", "--org", "B", "--site", "S", "--admin", "admin2"); code != 2 ||
		h.out.String() != "hub already has an organization; bootstrap refused\n" {
		t.Fatal(code, h.out.String())
	}
	if n := h.value(`SELECT count(*) FROM organizations`); n != "1" {
		t.Fatal(n)
	}
}

// `values['display-name'] ?? admin`: bo‘sh satr berilsa u yoziladi.
func TestBootstrapDisplayName(t *testing.T) {
	h := newHarness(t)
	if code := h.cli("bootstrap", "--org", "A", "--site", "S", "--admin", "admin", "--display-name="); code != 0 {
		t.Fatal(code)
	}
	if v := h.value(`SELECT display_name FROM users`); v != "" {
		t.Fatalf("%q", v)
	}
}

func TestResetPassword(t *testing.T) {
	h := newHarness(t)
	org, _, teacher := h.seed()
	if _, err := h.env.db.Exec(`UPDATE users SET failed_login_count = 10, locked_until = now() + interval '10 minutes', disabled_at = now() WHERE id = $1`, teacher); err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"a", "b"} {
		if _, err := h.env.db.Exec(`INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at)
			VALUES ($1, $2, now(), now() + interval '1 hour')`, teacher, []byte(token)); err != nil {
			t.Fatal(err)
		}
	}
	if code := h.cli("reset-password", "TEACHER1"); code != 0 {
		t.Fatal(code, h.out.String())
	}
	password := h.password()
	if want := "password: " + password + "\n(parol faqat shu yerda ko'rsatiladi; birinchi kirishda almashtiriladi)\n"; h.out.String() != want {
		t.Fatalf("%q", h.out.String())
	}
	row := h.value(`SELECT concat_ws('|', must_change_password, failed_login_count, coalesce(locked_until::text, '-'), coalesce(disabled_at::text, '-'),
		(SELECT count(*) FROM auth_sessions)) FROM users WHERE id = $1`, teacher)
	if row != "t|0|-|-|0" || !identity.VerifyPassword(password, h.value(`SELECT password_hash FROM users WHERE id = $1`, teacher)) {
		t.Fatal(row)
	}
	// Audit: faqat {via: cli}, parol yo‘q.
	audit := h.value(`SELECT json_agg(a)::text FROM audit_events a WHERE organization_id = $1`, org)
	if strings.Contains(audit, password) || !strings.Contains(audit, `"auth.password_reset"`) || !strings.Contains(audit, `{"via": "cli"}`) {
		t.Fatal(audit)
	}
	if code := h.cli("reset-password", "ghost"); code != 1 || h.out.String() != "no such user: ghost\n" {
		t.Fatal(code, h.out.String())
	}
	for _, args := range [][]string{{"reset-password"}, {"reset-password", "a", "b"}, {"reset-password", ""}} {
		if code := h.cli(args...); code != 1 || h.out.String() != "usage: netschool-admin reset-password <username>\n" {
			t.Fatal(args, code, h.out.String())
		}
	}
}

func TestMeshAgentInstaller(t *testing.T) {
	h := newHarness(t)
	_, site, _ := h.seed()
	out := filepath.Join(t.TempDir(), "agent.exe")
	install := func(site, arch string) int {
		return h.cli("mesh-agent-installer", "--site", site, "--arch", arch, "--out", out)
	}
	for _, c := range [][2]string{{"Yo'q", "x64"}, {"Maktab 1 bino A", "ia64"}} {
		if code := install(c[0], c[1]); code != 1 {
			t.Fatal(c, code)
		}
	}
	h.env.meshAgents = nil
	if code := install("Maktab 1 bino A", "x64"); code != 2 || !strings.Contains(h.out.String(), "MESHCENTRAL_URL") {
		t.Fatal(code, h.out.String())
	}
	h.env.meshAgents = &agents{err: errors.New("HTTP 404")}
	if code := install("Maktab 1 bino A", "x64"); code != 2 || h.out.String() !=
		"MeshCentral could not provide the agent: HTTP 404\nIf the agent binary is missing, run `pnpm meshcentral:agents` and rebuild the meshcentral image.\n" {
		t.Fatalf("%d %q", code, h.out.String())
	}
	source := &agents{}
	h.env.meshAgents = source
	if _, err := h.env.db.Exec(`UPDATE sites SET mesh_domain_id = 'bino-a' WHERE id = $1`, site); err != nil {
		t.Fatal(err)
	}
	if code := install("Maktab 1 bino A", "x64"); code != 2 || len(source.groups) != 0 ||
		h.out.String() != "site Maktab 1 bino A uses MeshCentral domain \"bino-a\": only the default domain is supported\n" {
		t.Fatal(code, h.out.String())
	}
	if _, err := os.Stat(out); err == nil {
		t.Fatal("rad etilganda o‘rnatuvchi yozilmaydi")
	}
	if _, err := h.env.db.Exec(`UPDATE sites SET mesh_domain_id = NULL WHERE id = $1`, site); err != nil {
		t.Fatal(err)
	}
	if code := install("Maktab 1 bino A", "arm64"); code != 0 {
		t.Fatal(code, h.out.String())
	}
	body, err := os.ReadFile(out)
	if err != nil || string(body) != "MZ agent arm64" || strings.Join(source.groups, ",") != "NetSchool — Maktab 1 bino A" {
		t.Fatal(string(body), source.groups, err)
	}
	if want := out + ": 14 bytes, group \"NetSchool — Maktab 1 bino A\", arm64\n"; h.out.String() != want {
		t.Fatalf("%q", h.out.String())
	}
	if v := h.value(`SELECT mesh_domain_id FROM sites WHERE id = $1`, site); v != "" {
		t.Fatalf("%q", v)
	}
	details := h.value(`SELECT details::text FROM audit_events WHERE action = 'mesh.agent_installer' AND site_id = $1`, site)
	if details != `{"via": "cli", "arch": "arm64", "meshid": "mesh//g1", "linkedDomain": true}` {
		t.Fatal(details)
	}
}

// central soxta markaz: claim so‘rovini tekshirib, berilgan javobni qaytaradi.
func central(t *testing.T, status int, body string, publicKey *string) *campus.Config {
	t.Helper()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var claim struct{ Token, PublicKey string }
		if r.Method != "POST" || r.URL.Path != "/api/v1/campus/claim" || r.Header.Get("Content-Type") != "application/json" ||
			json.NewDecoder(r.Body).Decode(&claim) != nil || claim.Token != "nsc_sinov" {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		if publicKey != nil {
			*publicKey = claim.PublicKey
		}
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	return &campus.Config{CentralURL: server.URL, CA: ca, KeyFile: filepath.Join(t.TempDir(), "hub.key")}
}

const claimed = `{"hubId":"0e8f7c2a-6f43-4d2b-9a57-2b7c0f9f3d11","organizationName":"Universitet"}`

func TestCampusJoin(t *testing.T) {
	h := newHarness(t)
	org, _, _ := h.seed()
	if _, err := h.env.db.Exec(`INSERT INTO audit_events (organization_id, action, result, correlation_id, campus_pending)
		VALUES ($1, 'x', 'succeeded', 'c', false)`, org); err != nil {
		t.Fatal(err)
	}
	if code := h.cli("campus-join", "--token", "nsc_sinov"); code != 1 ||
		h.out.String() != "campus-join needs CENTRAL_URL, CENTRAL_CA_FILE and CAMPUS_KEY_FILE\n" {
		t.Fatal(code, h.out.String())
	}
	var publicKey string
	h.env.campus = central(t, http.StatusCreated, claimed, &publicKey)
	if code := h.cli("campus-join"); code != 1 || h.out.String() != "usage: netschool-admin campus-join --token <token>\n" {
		t.Fatal(code, h.out.String())
	}
	if code := h.cli("campus-join", "--token", "nsc_sinov"); code != 0 ||
		h.out.String() != "joined Universitet as campus hub 0e8f7c2a-6f43-4d2b-9a57-2b7c0f9f3d11\n" {
		t.Fatal(code, h.out.String())
	}
	// Kalit: 0600, PKCS#8 Ed25519, yuborilgan ochiq kalitga mos.
	info, err := os.Stat(h.env.campus.KeyFile)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal(info, err)
	}
	raw, _ := os.ReadFile(h.env.campus.KeyFile)
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != "PRIVATE KEY" {
		t.Fatal("PKCS#8 PEM emas")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	spki, _ := x509.MarshalPKIXPublicKey(key.(ed25519.PrivateKey).Public())
	if publicKey != base64.RawURLEncoding.EncodeToString(spki) {
		t.Fatal("markazga boshqa ochiq kalit yuborildi")
	}
	row := h.value(`SELECT concat_ws('|', l.hub_id, u.username, u.disabled_at IS NOT NULL, (SELECT bool_and(campus_pending) FROM audit_events))
		FROM central_link l JOIN users u ON u.id = l.service_user_id`)
	if row != "0e8f7c2a-6f43-4d2b-9a57-2b7c0f9f3d11|_central|t|t" {
		t.Fatal(row)
	}
	// Ikkinchi marta: kalit ustidan yozilmaydi.
	if code := h.cli("campus-join", "--token", "nsc_sinov"); code != 1 ||
		h.out.String() != "already joined as campus hub 0e8f7c2a-6f43-4d2b-9a57-2b7c0f9f3d11\n" {
		t.Fatal(code, h.out.String())
	}
	if _, err := h.env.db.Exec(`DELETE FROM central_link`); err != nil {
		t.Fatal(err)
	}
	if code := h.cli("campus-join", "--token", "nsc_sinov"); code != 2 || h.out.String() != "key file already exists: "+h.env.campus.KeyFile+"\n" {
		t.Fatal(code, h.out.String())
	}
	if again, _ := os.ReadFile(h.env.campus.KeyFile); !bytes.Equal(again, raw) {
		t.Fatal("mavjud kalit o‘zgardi")
	}
}

// Muvaffaqiyatsiz claim’dan keyin kalit ham, bog‘ ham qolmaydi.
func TestCampusJoinFailures(t *testing.T) {
	h := newHarness(t)
	for _, c := range []struct {
		name   string
		config *campus.Config
		code   int
		out    string
	}{
		{"rad etildi", central(t, 409, `{"error":{"code":"conflict","reason":"pairing_expired"}}`, nil), 2,
			"central hub answered 409 conflict/pairing_expired\n"},
		{"tanasiz", central(t, 500, ``, nil), 2, "central hub answered 500\n"},
		{"yaroqsiz javob", central(t, 201, `{"hubId":"x"}`, nil), 1, ""},
		{"begona CA", func() *campus.Config {
			c := central(t, 201, claimed, nil)
			c.CA = otherCA(t)
			return c
		}(), 1, ""},
	} {
		h.env.campus = c.config
		h.out.Reset()
		code, err := execute(t.Context(), []string{"campus-join", "--token", "nsc_sinov"}, h.env)
		if code != c.code || h.out.String() != c.out || (c.code == 1) != (err != nil) {
			t.Fatalf("%s: %d %q %v", c.name, code, h.out.String(), err)
		}
		if err != nil && strings.Contains(err.Error(), "nsc_sinov") {
			t.Fatalf("%s: token xato matnida: %v", c.name, err)
		}
		if _, err := os.Stat(c.config.KeyFile); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s: kalit qoldi: %v", c.name, err)
		}
		if n := h.value(`SELECT count(*) FROM central_link`); n != "0" {
			t.Fatalf("%s: bog‘ qoldi", c.name)
		}
	}
}

// run: muhit o‘qish, chiqish kodlari va stderr (main.ts).
func TestRunEnvironment(t *testing.T) {
	db := testdb.New(t)
	url := testdb.URL(t, db)
	secretFile := filepath.Join(t.TempDir(), "url")
	if err := os.WriteFile(secretFile, []byte(url+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	drizzle := testdb.DrizzleDir(t)
	do := func(vars map[string]string, args ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		if _, ok := vars["HUB_MIGRATIONS_DIR"]; !ok {
			vars["HUB_MIGRATIONS_DIR"] = drizzle
		}
		code := run(t.Context(), args, func(k string) string { return vars[k] }, &stdout, &stderr)
		return code, stdout.String(), stderr.String()
	}
	if code, out, errs := do(map[string]string{}, "migrate"); code != 1 || out != "" || errs != "DATABASE_URL or DATABASE_URL_FILE is required\n" {
		t.Fatal(code, out, errs)
	}
	// _FILE (Docker secret) ustun.
	if code, out, errs := do(map[string]string{"DATABASE_URL_FILE": secretFile, "DATABASE_URL": "bekor"}, "migrate"); code != 0 || out != "migrations applied\n" || errs != "" {
		t.Fatal(code, out, errs)
	}
	for _, dsn := range []string{"postgres://u:MAXFIY-parol@host:notaport/db", "postgres://u:MAXFIY parol@[::1/db", "http://u:MAXFIY@h/d", "MAXFIY"} {
		if code, out, errs := do(map[string]string{"DATABASE_URL": dsn}, "migrate"); code != 1 || out != "" ||
			!strings.HasPrefix(errs, "netschool-admin: ") || strings.Contains(errs, "MAXFIY") {
			t.Fatalf("%d %q %q", code, out, errs)
		}
	}
	if code, _, errs := do(map[string]string{"DATABASE_URL": url, "CENTRAL_URL": "http://markaz"}, "migrate"); code != 1 || errs !=
		"Invalid configuration: CENTRAL_URL must be an https origin without a path; CENTRAL_CA_FILE is required when CENTRAL_URL is set; CAMPUS_KEY_FILE is required when CENTRAL_URL is set\n" {
		t.Fatal(code, errs)
	}
	// Token hech qanday xato matniga tushmaydi (Node parseArgs uni qaytarib yozardi).
	for _, args := range [][]string{
		{"campus-join", "nsc_MAXFIY"},
		{"campus-join", "--tokennsc_MAXFIY"},
		{"campus-join", "--tokn=nsc_MAXFIY"},
		{"campus-join", "-tnsc_MAXFIY"},
		{"campus-join", "--token", "nsc_a", "nsc_MAXFIY"},
		{"campus-join", "--", "nsc_MAXFIY"},
	} {
		code, out, errs := do(map[string]string{"DATABASE_URL": url}, args...)
		if code != 1 || strings.Contains(out+errs, "MAXFIY") || !strings.HasPrefix(errs, "netschool-admin: ") {
			t.Fatalf("%v: %d %q %q", args, code, out, errs)
		}
	}
	for args, want := range map[string]string{
		"--org":          "Option '--org <value>' argument missing",
		"--org --site x": "Option '--org' argument is ambiguous.\nDid you forget to specify the option argument for '--org'?\nTo specify an option argument starting with a dash use '--org=-XYZ'.",
		"--nope":         "Unknown option '--nope'",
		"--nope=1":       "Unknown option '--nope'",
		"-x":             "Unknown option '-x'",
		"extra":          "Unexpected argument 'extra'. This command does not take positional arguments",
	} {
		if code, _, errs := do(map[string]string{"DATABASE_URL": url}, append([]string{"bootstrap"}, strings.Fields(args)...)...); code != 1 || errs != "netschool-admin: "+want+"\n" {
			t.Errorf("%q: %d %q", args, code, errs)
		}
	}
}

// MeshCentral faqat to‘rtala qiymat bilan (main.ts); qisman sozlama xato emas.
func TestMeshConfigIsAllOrNothing(t *testing.T) {
	full := map[string]string{"MESHCENTRAL_URL": "wss://mesh:4430/control.ashx", "MESHCENTRAL_USERNAME": "svc",
		"MESHCENTRAL_PASSWORD": "pw", "MESHCENTRAL_CA": "pem"}
	get := func(skip string) devices.MeshAgentSource {
		source, err := meshAgents(func(k string) string {
			if k == skip {
				return ""
			}
			return full[k]
		})
		if err != nil {
			t.Fatal(err)
		}
		return source
	}
	if get("") == nil {
		t.Fatal("to‘liq sozlama")
	}
	for name := range full {
		if get(name) != nil {
			t.Errorf("%s siz MeshCentral sozlanmagan", name)
		}
	}
}

// otherCA markaznikidan boshqa o‘z-o‘zini imzolagan CA.
func otherCA(t *testing.T) []byte {
	t.Helper()
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, template, template, public, private)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}
