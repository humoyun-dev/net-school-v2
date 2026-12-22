package web

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

const wantCSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'"

// dist: index.html, assets/ (fayl, papka, nuqtali fayl), dist tashqarisida sir fayl va ichkaridagi symlink.
func dist(t *testing.T) (dir string, next *recorder) {
	t.Helper()
	dir = t.TempDir()
	write := func(name, body string) {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("index.html", "<!doctype html><head><title>NetSchool</title></head>")
	write("assets/app-abc123.js", "console.log(1)")
	write("assets/sub/inner.css", "a{}")
	write("assets/.hidden", "x")
	write("assets/empty.txt", "")
	return dir, &recorder{}
}

type recorder struct{ hits []string }

func (n *recorder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	n.hits = append(n.hits, r.Method+" "+r.URL.Path)
	w.WriteHeader(http.StatusTeapot)
}

func serve(t *testing.T, dir string, next http.Handler, gateway string) http.Handler {
	t.Helper()
	h, err := New(Config{Dir: dir, GatewayOrigin: gateway}, next)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func get(h http.Handler, method, target string, header ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, nil)
	for i := 0; i < len(header); i += 2 {
		r.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestCSPMatchesNest(t *testing.T) {
	if got := CSP("", ""); got != wantCSP {
		t.Fatalf("CSP:\n%s", got)
	}
	if got := CSP("https://localhost:8444", "abc"); !strings.Contains(got, "style-src 'self' 'nonce-abc'") || !strings.Contains(got, "frame-src https://localhost:8444;") {
		t.Fatalf("CSP: %s", got)
	}
}

func TestPageHasNonceCSPAndNoStore(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	for _, path := range []string{"/", "/rooms/123", "/power", "/assets", "/api2", "/favicon.ico"} {
		w := get(h, "GET", path)
		body := w.Body.String()
		nonce := regexp.MustCompile(`<meta name="csp-nonce" content="([A-Za-z0-9+/=]{24})">`).FindStringSubmatch(body)
		if w.Code != 200 || nonce == nil {
			t.Fatalf("%s: %d %s", path, w.Code, body)
		}
		hd := w.Header()
		wantStyle := "style-src 'self' 'nonce-" + nonce[1] + "'"
		for name, want := range map[string]string{
			"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer", "Content-Security-Policy": strings.Replace(wantCSP, "style-src 'self'", wantStyle, 1),
		} {
			if hd.Get(name) != want {
				t.Errorf("%s %s = %q, want %q", path, name, hd.Get(name), want)
			}
		}
		if !strings.HasPrefix(hd.Get("ETag"), `W/"`) || hd.Get("X-Correlation-Id") == "" {
			t.Errorf("%s: ETag/correlation: %v", path, hd)
		}
	}
	if a, b := get(h, "GET", "/").Body.String(), get(h, "GET", "/").Body.String(); a == b {
		t.Fatal("nonce har javobda yangi bo‘lishi kerak")
	}
	if len(next.hits) != 0 {
		t.Fatalf("panel next’ga tushmasligi kerak: %v", next.hits)
	}
}

func TestHeadHasNoBodyButSameHeaders(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	w := get(h, "HEAD", "/rooms/1")
	if w.Code != 200 || w.Body.Len() != 0 || w.Header().Get("Content-Length") == "0" || w.Header().Get("Content-Length") == "" {
		t.Fatalf("HEAD: %d %v", w.Code, w.Header())
	}
}

func TestOnlyPanelPathsAreServed(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	get(h, "POST", "/")
	get(h, "OPTIONS", "/x")
	get(h, "GET", "/api")
	get(h, "GET", "/api/v1/nope")
	get(h, "HEAD", "/api/")
	get(h, "GET", "/rtc/x", "Connection", "keep-alive, Upgrade", "Upgrade", "websocket")
	if len(next.hits) != 6 {
		t.Fatalf("next: %v", next.hits)
	}
	// Katta-kichik harf va foiz-kodlangan `api` panelga tushadi (Nest `req.path` xom yo‘l).
	for _, path := range []string{"/API/v1/x", "/%61pi/v1/x", "//api/v1/x"} {
		if w := get(h, "GET", path); w.Code != 200 {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
}

func TestAssetHeaders(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	mtime := time.Date(2026, 1, 2, 3, 4, 5, 700_000_000, time.UTC)
	if err := os.Chtimes(filepath.Join(dir, "assets", "app-abc123.js"), mtime, mtime); err != nil {
		t.Fatal(err)
	}
	w := get(h, "GET", "/assets/app-abc123.js?v=1")
	hd := w.Header()
	// ETag: o‘lcham va ms vaqti o‘n oltilik (Node `etag(stat)`).
	want := map[string]string{
		"Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable",
		"Content-Security-Policy": wantCSP, "Accept-Ranges": "bytes", "Content-Length": "14",
		"Last-Modified": "Fri, 02 Jan 2026 03:04:05 GMT", "ETag": `W/"e-19b7ca98f44"`,
	}
	if w.Code != 200 || w.Body.String() != "console.log(1)" {
		t.Fatalf("%d %q", w.Code, w.Body)
	}
	for k, v := range want {
		if hd.Get(k) != v {
			t.Errorf("%s = %q, want %q", k, hd.Get(k), v)
		}
	}
}

func TestMtimeIsRoundedToMillisecondsLikeNode(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	p := filepath.Join(dir, "assets", "app-abc123.js")
	mtime := time.Unix(1700000000, 999_600_000) // Node: 1700000001000 ms → keyingi soniya
	if err := os.Chtimes(p, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	hd := get(h, "GET", "/assets/app-abc123.js").Header()
	if hd.Get("ETag") != `W/"e-18bcfe56be8"` || hd.Get("Last-Modified") != "Tue, 14 Nov 2023 22:13:21 GMT" {
		t.Fatalf("%v", hd)
	}
}

func TestAssetErrors(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	cases := []struct {
		path string
		want int
	}{
		{"/assets/nope.js", 404}, {"/assets/", 404}, {"/assets/sub/", 404}, {"/assets/app-abc123.js/", 404},
		{"/assets/.hidden", 404}, {"/assets/%2ehidden", 404}, {"/assets/..%2f..%2findex.html", 404},
		{"/assets/%2e%2e/index.html", 404}, {"/assets/%ff", 400}, {"/assets/%c0%af", 400}, {"/assets/a%00b", 400},
		{"/assets/sub/../app-abc123.js", 200}, {"/assets/%61pp-abc123.js", 200}, {"/assets//app-abc123.js", 200},
	}
	for _, c := range cases {
		w := get(h, "GET", c.path)
		if w.Code != c.want {
			t.Errorf("%s: %d, want %d", c.path, w.Code, c.want)
		}
		if c.want >= 400 {
			if w.Body.String() != "Not found" || w.Header().Get("Content-Type") != "text/plain; charset=utf-8" ||
				w.Header().Get("Content-Security-Policy") != wantCSP || w.Header().Get("ETag") == "" {
				t.Errorf("%s: %q %v", c.path, w.Body, w.Header())
			}
		}
	}
}

func TestDirectoryRedirects(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	w := get(h, "GET", "/assets/sub?x=1")
	if w.Code != 301 || w.Header().Get("Location") != "/assets/sub/?x=1" || w.Header().Get("Content-Security-Policy") != "default-src 'none'" ||
		!strings.Contains(w.Body.String(), "Redirecting to /assets/sub/?x=1") {
		t.Fatalf("%d %v %s", w.Code, w.Header(), w.Body)
	}
}

func TestSymlinkInsideDistIsFollowedLikeNest(t *testing.T) {
	dir, next := dist(t)
	if err := os.Symlink(filepath.Join(dir, "assets", "app-abc123.js"), filepath.Join(dir, "assets", "alias.js")); err != nil {
		t.Fatal(err)
	}
	if w := get(serve(t, dir, next, ""), "GET", "/assets/alias.js"); w.Code != 200 || w.Body.String() != "console.log(1)" {
		t.Fatalf("%d", w.Code)
	}
}

func TestConditionalRequests(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	first := get(h, "GET", "/assets/app-abc123.js")
	etag, lm := first.Header().Get("ETag"), first.Header().Get("Last-Modified")

	w := get(h, "GET", "/assets/app-abc123.js", "If-None-Match", etag)
	if w.Code != 304 || w.Body.Len() != 0 || w.Header().Get("Content-Type") != "" || w.Header().Get("ETag") != etag {
		t.Fatalf("304: %d %v", w.Code, w.Header())
	}
	if w := get(h, "GET", "/assets/app-abc123.js", "If-Modified-Since", lm); w.Code != 304 {
		t.Fatalf("IMS: %d", w.Code)
	}
	if w := get(h, "GET", "/assets/app-abc123.js", "If-None-Match", `W/"nope"`); w.Code != 200 {
		t.Fatalf("stale: %d", w.Code)
	}
	w = get(h, "GET", "/assets/app-abc123.js", "If-Match", `"nope"`)
	// 412 da fayl ETag’i, Cache-Control va Last-Modified xato javobida qoladi (Nest ham).
	if w.Code != 412 || w.Body.String() != "Not found" || w.Header().Get("ETag") != etag || w.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("412: %d %v", w.Code, w.Header())
	}
	if w := get(h, "GET", "/assets/app-abc123.js", "If-Match", etag); w.Code != 200 {
		t.Fatalf("If-Match: %d", w.Code)
	}
	if w := get(h, "GET", "/assets/app-abc123.js", "If-Unmodified-Since", "Mon, 01 Jan 2001 00:00:00 GMT"); w.Code != 412 {
		t.Fatalf("IUS: %d", w.Code)
	}
	if w := get(h, "GET", "/", "If-None-Match", "*"); w.Code != 304 {
		t.Fatalf("page *: %d", w.Code)
	}
}

func TestRanges(t *testing.T) {
	dir, next := dist(t)
	h := serve(t, dir, next, "")
	etag := get(h, "GET", "/assets/app-abc123.js").Header().Get("ETag")
	for _, c := range []struct {
		rng, ifRange string
		status       int
		body, cr     string
	}{
		{"bytes=0-6", "", 206, "console", "bytes 0-6/14"},
		{"bytes=-3", "", 206, "(1)", "bytes 11-13/14"},
		{"bytes=7-", "", 206, ".log(1)", "bytes 7-13/14"},
		{"bytes=0-3,2-6", "", 206, "console", "bytes 0-6/14"},
		{"bytes=0-1,5-6", "", 200, "console.log(1)", ""},
		{"bytes=99-", "", 416, "Not found", "bytes */14"},
		{"bytes=abc", "", 200, "console.log(1)", ""},
		{"bytes=0-6", `"other"`, 200, "console.log(1)", ""},
		{"bytes=0-6", etag, 206, "console", "bytes 0-6/14"},
		{"items=0-6", "", 200, "console.log(1)", ""},
	} {
		hdr := []string{"Range", c.rng}
		if c.ifRange != "" {
			hdr = append(hdr, "If-Range", c.ifRange)
		}
		w := get(h, "GET", "/assets/app-abc123.js", hdr...)
		body, _ := io.ReadAll(w.Body)
		if w.Code != c.status || string(body) != c.body || w.Header().Get("Content-Range") != c.cr {
			t.Errorf("%v: %d %q %q", c, w.Code, body, w.Header().Get("Content-Range"))
		}
	}
	if w := get(h, "GET", "/assets/empty.txt", "Range", "bytes=0-1"); w.Code != 416 {
		t.Fatalf("empty: %d", w.Code)
	}
}

func TestNewRequiresIndex(t *testing.T) {
	if _, err := New(Config{Dir: t.TempDir()}, nil); err == nil || err.Error() != "WEB_DIST_DIR must contain index.html" {
		t.Fatalf("%v", err)
	}
}
