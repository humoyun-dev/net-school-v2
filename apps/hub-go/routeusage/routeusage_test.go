package routeusage

import (
	"bytes"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// contractLine scripts/migration/route_usage.py dagi LINE ifodasining nusxasi.
var contractLine = regexp.MustCompile(`route_usage hub=(\S+) since=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ at=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ` +
	`(?: method=(\S+) pattern="(/(?:[^"\\]|\\.)*)" fallback=(true|false) client="((?:[^"\\]|\\.)*)" count=([1-9]\d*)| records=(\d+)( final=true)?)$`)

func capture(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return &buf
}

// lines har qatorni shartnomaga tekshiradi va sana prefiksisiz, vaqtsiz qaytaradi.
func lines(t *testing.T, buf *bytes.Buffer) []string {
	t.Helper()
	var out []string
	for line := range strings.Lines(buf.String()) {
		line = strings.TrimSuffix(line, "\n")
		if !contractLine.MatchString(line) || strings.Count(line, "route_usage") != 1 {
			t.Errorf("shartnomaga mos emas: %q", line)
		}
		_, rest, _ := strings.Cut(line, " at=")
		_, rest, _ = strings.Cut(rest, " ")
		out = append(out, rest)
	}
	buf.Reset()
	return out
}

func routes(patterns ...string) []httpx.Route {
	var out []httpx.Route
	for _, p := range patterns {
		method, path, _ := strings.Cut(p, " ")
		out = append(out, httpx.Route{Method: method, Pattern: path})
	}
	return out
}

func TestClassifier(t *testing.T) {
	served := routes("GET /api/v1/healthz", "GET /api/v1/commands/{commandId}", "GET /rtc/{path...}")
	known := append(routes("POST /api/v1/power-actions/{id}"), served...)
	for _, panel := range []bool{false, true} {
		classify := Classifier(served, known, panel)
		check := func(method, path, pattern string, fallback bool, header ...string) {
			t.Helper()
			r := httptest.NewRequest(method, path, nil)
			for i := 0; i < len(header); i += 2 {
				r.Header.Set(header[i], header[i+1])
			}
			if p, f := classify(r); p != pattern || f != fallback {
				t.Errorf("panel=%v %s %s: %q %v, kutilgan %q %v", panel, method, path, p, f, pattern, fallback)
			}
		}
		check("GET", "/api/v1/healthz", "/api/v1/healthz", false)
		check("HEAD", "/api/v1/healthz/", "/api/v1/healthz", false)
		check("GET", "/api/v1/commands/7d9c4c1e-secret?token=abc", "/api/v1/commands/{commandId}", false)
		// Gibrid rejimda NestJS’ga qolgan yo‘l: naqshi ma’lum, lekin Go xizmat qilmaydi.
		check("POST", "/api/v1/power-actions/42", "/api/v1/power-actions/{id}", true)
		// Noma’lum yo‘l: xom yo‘l yozilmaydi.
		check("GET", "/api/v1/old/0123456789abcdef?x=1", "/api/v1/*", true)
		check("POST", "/api/v1/healthz", "/api/v1/*", true)
		check("GET", "/rtc/v1", "/rtc/{path...}", false, "Connection", "upgrade", "Upgrade", "websocket")
		check("POST", "/rtc", "/*", true)
		check("POST", "/favicon.ico", "/*", true)
		if panel {
			check("GET", "/", "/*", false)
			check("GET", "/lessons/abc", "/*", false)
			check("HEAD", "/assets/index-abc.js", "/assets/*", false)
			// `/api` panelga tushmaydi.
			check("GET", "/api", "/*", true)
		} else {
			check("GET", "/", "/*", true)
		}
	}
}

func TestFlushLinesFollowContract(t *testing.T) {
	buf := capture(t)
	l := New("hub-1")
	h := l.Wrap(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}), func(r *http.Request) (string, bool) {
		return "/api/v1/me", r.URL.Path == "/old"
	})
	send := func(method, path, agent string) {
		r := httptest.NewRequest(method, path, nil)
		r.Header.Set("User-Agent", agent)
		h.ServeHTTP(httptest.NewRecorder(), r)
	}
	send("GET", "/me", "node")
	send("GET", "/me", "node")
	send("GET", "/old", "Mozilla/5.0 (Windows NT 10.0)")
	send("GET", "/me", "")
	// Mijoz yozadigan satr va usul qator shartnomasini buza olmaydi.
	send("route_usage", "/me", `route_usage"nestproxy:`)
	send("GET", "/me", strings.Repeat("é", 40))
	l.flush(time.Now(), false)
	got := lines(t, buf)
	want := []string{
		`method=GET pattern="/api/v1/me" fallback=false client="" count=1`,
		`method=GET pattern="/api/v1/me" fallback=false client="--------------------------------" count=1`,
		`method=GET pattern="/api/v1/me" fallback=false client="node" count=2`,
		`method=GET pattern="/api/v1/me" fallback=true client="Mozilla/5.0" count=1`,
		`method=OTHER pattern="/api/v1/me" fallback=false client="route-usage-nestproxy-" count=1`,
		`records=5`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("qatorlar:\n%s", strings.Join(got, "\n"))
	}
	// Flush’dan keyin sanoq nolga tushadi: count=0 qatori yo‘q.
	l.flush(time.Now(), false)
	if got := lines(t, buf); len(got) != 1 || got[0] != "records=0" {
		t.Fatalf("bo‘sh flush: %q", got)
	}
}

func TestKeysAreCapped(t *testing.T) {
	buf := capture(t)
	l := New("hub-1")
	for i := range maxKeys + 500 {
		l.record("GET", "/api/v1/me", false, "agent-"+time.Duration(i).String())
	}
	l.flush(time.Now(), false)
	got := lines(t, buf)
	// Chegaradan oshgani noma’lum mijoz (`""`) bo‘lib qo‘shiladi: skript uni «aniqlanmagan» deb sanaydi.
	want := `method=GET pattern="/api/v1/me" fallback=false client="" count=500`
	if len(got) != maxKeys+2 || got[0] != want {
		t.Fatalf("%d qator, birinchisi %q", len(got), got[0])
	}
}

func TestStartAndStop(t *testing.T) {
	buf := &syncBuffer{}
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	l := New("hub-1")
	stop := l.Start(5 * time.Millisecond)
	first := buf.String()
	if !regexp.MustCompile(`route_usage hub=hub-1 since=(\S+) at=(\S+) records=0\n$`).MatchString(first) {
		t.Fatalf("boshlang‘ich xulosa: %q", first)
	}
	m := regexp.MustCompile(`since=(\S+) at=(\S+)`).FindStringSubmatch(first)
	if m[1] != m[2] {
		t.Fatalf("boshida at = since bo‘lishi kerak: %q", first)
	}
	for deadline := time.Now().Add(5 * time.Second); strings.Count(buf.String(), "records=0") < 3; {
		if time.Now().After(deadline) {
			t.Fatal("so‘rov bo‘lmasa ham davriy xulosa yozilmadi")
		}
		time.Sleep(time.Millisecond)
	}
	l.record("GET", "/api/v1/me", false, "node")
	stop()
	all := buf.String()
	if !strings.HasSuffix(all, " records=1 final=true\n") && !strings.HasSuffix(all, " records=0 final=true\n") {
		t.Fatalf("oxirgi qator final bo‘lishi kerak: %q", all[max(len(all)-200, 0):])
	}
	if strings.Count(all, "final=true") != 1 || !strings.Contains(all, `client="node" count=1`) {
		t.Fatalf("yozuv yo‘qoldi yoki final ikki marta: %q", all)
	}
}

// syncBuffer davriy flush gorutinasi va sinov bir vaqtda o‘qib-yozadi.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}
