package main

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// Holat, uzunlik va ETag qiymatlari startTestApp HTTPS javoblaridan olingan.
func TestHealthMethods(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("TEST_DATABASE_URL: alohida PostgreSQL sinov bazasi kerak")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	mux := routes(db, nil, "", nil)
	for _, want := range []struct {
		status int
		length int
		tag    string
	}{
		{200, 64, `W/"40-wTrVLhyMw6INtHn1ukx9ZUEPBow"`},
		{503, 72, `W/"48-YP5cX/8+4UkJKxSBICpkc3FzBE0"`},
	} {
		if want.status == 503 {
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
		}
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			for _, tc := range []struct {
				ifNoneMatch  string
				cacheControl string
				fresh        bool
			}{
				{}, {want.tag, "", true}, {"*", "", true},
				{`"old", ` + strings.TrimPrefix(want.tag, "W/"), "", true},
				{`"old"`, "", false}, {want.tag, "max-age=0, no-cache", false},
			} {
				r := httptest.NewRequest(method, "/api/v1/healthz", nil)
				r.Header.Set(httpx.CorrelationHeader, "health-probe")
				r.Header.Set("If-None-Match", tc.ifNoneMatch)
				r.Header.Set("Cache-Control", tc.cacheControl)
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, r)
				h := w.Header()
				if h.Get(httpx.CorrelationHeader) != "health-probe" || h.Get("ETag") != want.tag {
					t.Fatalf("%s: %v", method, h)
				}
				if tc.fresh && want.status == 200 {
					if w.Code != 304 || w.Body.Len() != 0 || h.Get("Content-Type") != "" || h.Get("Content-Length") != "" {
						t.Fatalf("%s: HTTP %d, %v, %q", method, w.Code, h, w.Body)
					}
					continue
				}
				length := want.length
				if method == http.MethodHead {
					length = 0
				}
				if w.Code != want.status || w.Body.Len() != length || h.Get("Content-Length") != strconv.Itoa(want.length) || h.Get("Content-Type") != "application/json; charset=utf-8" {
					t.Fatalf("%s: HTTP %d, %v, %q", method, w.Code, h, w.Body)
				}
			}
		}
	}
}

func TestUnsupportedHealthMethods(t *testing.T) {
	mux := routes(nil, nil, "", nil)
	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"} {
		r := httptest.NewRequest(method, "/api/v1/healthz", nil)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		id := w.Header().Get(httpx.CorrelationHeader)
		body := fmt.Sprintf(`{"error":{"code":"not_found","message":"Not found","correlationId":%q}}`, id)
		if id == "" || w.Code != 404 || w.Header().Get("Allow") != "" || w.Body.String() != body {
			t.Fatalf("%s: HTTP %d, %v, %q", method, w.Code, w.Header(), w.Body)
		}
	}
}

func TestNestFallbackConfig(t *testing.T) {
	if h, err := nestFallback("", ""); h != nil || err != nil {
		t.Fatalf("upstream bo‘sh bo‘lsa fallback yo‘q: %v %v", h, err)
	}
	for _, upstream := range []string{"https://127.0.0.1:8446", "http://127.0.0.1:8446", "://"} {
		if h, err := nestFallback(upstream, ""); h != nil || err == nil {
			t.Fatalf("%s: CA yoki https bo‘lmasa hub ishga tushmasligi kerak", upstream)
		}
	}
}

func TestLoadSettings(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if s, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": "https://hub"})); err != nil || s.Media != nil || s.RecordingsEnabled || s.PublicOrigin != "https://hub" {
		t.Fatalf("standart: %+v %v", s, err)
	}
	for _, origin := range []string{"", "https://", "http://hub", "wss://hub", "https://hub/", "https://hub/x", "https://hub?x=1", "https://hub#f",
		"https://u@hub", "https://HUB", "https://hub:443", "https://hub:0443", "https://hub:0", "https://hub:65536", "https://hub:", "https://:8443",
		"https://hub:8443/path", "https://hub name", "https://bücher.de", " https://hub", "https://hub "} {
		if _, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": origin})); err == nil {
			t.Errorf("PUBLIC_ORIGIN %q qabul qilindi", origin)
		}
	}
	for _, origin := range []string{"https://hub", "https://hub.school.lan", "https://hub:8443", "https://127.0.0.1:9443", "https://[::1]:8443", "https://xn--bcher-kva.de"} {
		if _, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": origin})); err != nil {
			t.Errorf("PUBLIC_ORIGIN %q rad etildi: %v", origin, err)
		}
	}
	if s, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": "https://hub", "HUB_WORKERS_OWNER": "go"})); err != nil || !s.WorkersGo {
		t.Fatalf("HUB_WORKERS_OWNER=go: %+v %v", s, err)
	}
	if s, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": "https://hub", "HUB_EVENTS_POLL_MS": "250"})); err != nil || s.EventsPoll != 250*time.Millisecond {
		t.Fatalf("HUB_EVENTS_POLL_MS: %+v %v", s, err)
	}
	if (settings{}).eventsPoll() != time.Second || (settings{WorkersGo: true}).eventsPoll() != 30*time.Second ||
		(settings{WorkersGo: true, EventsPoll: time.Minute}).eventsPoll() != time.Minute {
		t.Fatal("eventsPoll standart qiymatlari")
	}
	for _, poll := range []string{"0", "-1", "1.5", "abc", "3600001"} {
		if _, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": "https://hub", "HUB_EVENTS_POLL_MS": poll})); err == nil {
			t.Errorf("HUB_EVENTS_POLL_MS %q qabul qilindi", poll)
		}
	}
	secret := strings.Repeat("s", 32)
	s, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": "https://hub", "RECORDINGS_ENABLED": "true", "LIVEKIT_URL": "http://sfu:7880", "LIVEKIT_API_KEY": "k", "LIVEKIT_API_SECRET": secret}))
	if err != nil || !s.RecordingsEnabled || s.Media == nil || s.Media.APIKey != "k" {
		t.Fatalf("sozlangan: %+v %v", s, err)
	}
	file := t.TempDir() + "/secret"
	os.WriteFile(file, []byte("  "+secret+"\r\n"), 0o600)
	if s, err := loadSettings(env(map[string]string{"PUBLIC_ORIGIN": "https://hub", "LIVEKIT_URL": "http://sfu:7880", "LIVEKIT_API_KEY": "k", "LIVEKIT_API_SECRET_FILE": file})); err != nil || s.Media.APISecret != secret {
		t.Fatalf("_FILE: %+v %v", s, err)
	}
	for name, m := range map[string]map[string]string{
		"yozuv":     {"RECORDINGS_ENABLED": "yes"},
		"ishchilar": {"PUBLIC_ORIGIN": "https://hub", "HUB_WORKERS_OWNER": "both"},
		"media":     {"PUBLIC_ORIGIN": "https://hub", "LIVEKIT_URL": "https://sfu:7880", "LIVEKIT_API_KEY": "k", "LIVEKIT_API_SECRET": secret},
		"fayl yo‘q": {"PUBLIC_ORIGIN": "https://hub", "LIVEKIT_URL": "http://sfu:7880", "LIVEKIT_API_KEY": "k", "LIVEKIT_API_SECRET_FILE": "/nonexistent"},
	} {
		if _, err := loadSettings(env(m)); err == nil {
			t.Errorf("%s: qabul qilindi", name)
		}
	}
}

// Bir nechta `_FILE` o‘qilmasa, xabar doim birinchisi (LIVEKIT_URL) haqida bo‘ladi.
func TestLoadSettingsFileErrorIsDeterministic(t *testing.T) {
	env := map[string]string{"PUBLIC_ORIGIN": "https://hub", "LIVEKIT_URL_FILE": "/nonexistent/url", "LIVEKIT_API_KEY_FILE": "/nonexistent/key", "LIVEKIT_API_SECRET_FILE": "/nonexistent/secret"}
	for range 50 {
		if _, err := loadSettings(func(k string) string { return env[k] }); err == nil || !strings.Contains(err.Error(), "/nonexistent/url") {
			t.Fatalf("xato: %v", err)
		}
	}
}

// Baza yetib bo‘lmasa yoki 0045/0046 qo‘llanmagan bo‘lsa hub LISTEN’da osilmay, aniq xato bilan chiqadi.
func TestRunStartupDatabaseChecks(t *testing.T) {
	empty := testdb.URL(t, testdb.Empty(t))
	for _, tc := range []struct{ name, dsn, want string }{
		{"unreachable", "postgres://u:p@127.0.0.1:1/x?sslmode=disable&connect_timeout=2", "PostgreSQL’ga ulanib bo‘lmadi"},
		{"no migrations", empty, "0045/0046"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for k, v := range map[string]string{"TLS_CERT_FILE": "unused.pem", "TLS_KEY_FILE": "unused.key", "DATABASE_URL": tc.dsn,
				"PUBLIC_ORIGIN": "https://hub", "HUB_ADDR": "127.0.0.1:0", "HUB_MIGRATE": "", "HUB_NEST_UPSTREAM": ""} {
				t.Setenv(k, v)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			err := run(ctx)
			if err == nil || ctx.Err() != nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("xato: %v (kontekst %v)", err, ctx.Err())
			}
		})
	}
}

// config.ts `files` va `recordings`: standartlar, tozalash chegaralari va yaroqsiz qiymatlar (`number` qoidasi).
func TestLoadSettingsArchive(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	base := map[string]string{"PUBLIC_ORIGIN": "https://hub"}
	with := func(extra map[string]string) map[string]string {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		for k, v := range extra {
			m[k] = v
		}
		return m
	}
	s, err := loadSettings(env(base))
	if err != nil || s.FilesDir != "" || s.FilesRetentionDays != 30 || s.RecordingsDir != "/var/lib/netschool/recordings" ||
		s.RecordingsRetentionDays != 7 || s.RecordingsQuotaBytes != 1<<40 {
		t.Fatalf("standart: %+v %v", s, err)
	}
	s, err = loadSettings(env(with(map[string]string{"FILES_DIR": "/data/files", "FILES_RETENTION_DAYS": "3650", "RECORDINGS_DIR": "/data/rec",
		"RECORDINGS_RETENTION_DAYS": "1", "RECORDINGS_QUOTA_BYTES": "9007199254740991"})))
	if err != nil || s.FilesDir != "/data/files" || s.FilesRetentionDays != 3650 || s.RecordingsDir != "/data/rec" ||
		s.RecordingsRetentionDays != 1 || s.RecordingsQuotaBytes != 1<<53-1 {
		t.Fatalf("berilgan: %+v %v", s, err)
	}
	for name, bad := range map[string]string{"FILES_RETENTION_DAYS": "0", "RECORDINGS_RETENTION_DAYS": "3651", "RECORDINGS_QUOTA_BYTES": "1.5"} {
		if _, err := loadSettings(env(with(map[string]string{name: bad}))); err == nil || err.Error() != name+" must be a positive integer" {
			t.Errorf("%s=%s: %v", name, bad, err)
		}
	}
	for _, bad := range []string{"abc", "-1", "9007199254740992"} {
		if _, err := loadSettings(env(with(map[string]string{"RECORDINGS_QUOTA_BYTES": bad}))); err == nil {
			t.Errorf("RECORDINGS_QUOTA_BYTES=%s qabul qilindi", bad)
		}
	}
}

func TestLoadSettingsWeb(t *testing.T) {
	env := func(m map[string]string) func(string) string {
		m["PUBLIC_ORIGIN"] = "https://hub"
		return func(k string) string { return m[k] }
	}
	dir := t.TempDir()
	if s, err := loadSettings(env(map[string]string{})); err != nil || s.WebDir != "" || s.GatewayOrigin != "" {
		t.Fatalf("standart: %+v %v", s, err)
	}
	if _, err := loadSettings(env(map[string]string{"WEB_DIST_DIR": dir})); err == nil || err.Error() != "WEB_DIST_DIR must contain index.html" {
		t.Fatalf("index.html yo‘q: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<head>"), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := loadSettings(env(map[string]string{"WEB_DIST_DIR": dir, "GATEWAY_PUBLIC_ORIGIN": "https://hub:8444"}))
	if err != nil || s.WebDir != dir || s.GatewayOrigin != "https://hub:8444" {
		t.Fatalf("berilgan: %+v %v", s, err)
	}
	for _, bad := range []string{"http://hub:8444", "https://hub:8444/x", "hub"} {
		if _, err := loadSettings(env(map[string]string{"GATEWAY_PUBLIC_ORIGIN": bad})); err == nil {
			t.Errorf("GATEWAY_PUBLIC_ORIGIN %q qabul qilindi", bad)
		}
	}
}

// DATABASE_URL `_FILE` (Docker secret) dan ham o‘qiladi; yaroqsiz manzil xato matniga (parol bilan) tushmaydi.
func TestRunNeverEchoesDatabaseURL(t *testing.T) {
	t.Setenv("TLS_CERT_FILE", "cert.pem")
	t.Setenv("TLS_KEY_FILE", "key.pem")
	t.Setenv("DATABASE_URL", "")
	for _, dsn := range []string{"postgres://u:MAXFIY@host:notaport/db", "MAXFIY", "http://u:MAXFIY@h/d"} {
		file := filepath.Join(t.TempDir(), "url")
		if err := os.WriteFile(file, []byte(dsn+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("DATABASE_URL_FILE", file)
		if err := run(t.Context()); err == nil || err.Error() != "DATABASE_URL yaroqsiz" {
			t.Fatalf("%v", err)
		}
	}
}
