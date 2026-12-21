package httpx

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMux(t *testing.T) {
	const origin = "https://hub.example"
	var seen *Ctx
	handle := func(c *Ctx) {
		seen = c
		c.W.WriteHeader(http.StatusNoContent)
	}
	routes := []Route{
		{Method: "POST", Pattern: "/api/v1/auth/login", Public: true, Handle: handle},
		{Method: "POST", Pattern: "/api/v1/device/commands/{commandId}/receipt", Device: true, Handle: handle},
		{Method: "GET", Pattern: "/api/v1/me", AllowDuringPasswordChange: true, Handle: handle},
	}
	fellBack := ""
	fallback := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		fellBack = "body:" + string(body)
	})
	for _, tc := range []struct {
		method, path, origin, body string
		fallback                   bool
		status                     int
	}{
		{"GET", "/api/v1/no-such", "", "", false, 404},
		{"PUT", "/api/v1/me", origin, "", false, 404},
		{"GET", "/api/v1/me", "", "", false, 401},
		{"GET", "/api/v1/me/", "", "", false, 401},
		{"GET", "/api/v1//me", "", "", false, 404},
		{"POST", "/api/v1/auth/login", "", "", false, 403},
		{"POST", "/api/v1/auth/login", "https://evil.example", "", false, 403},
		{"POST", "/api/v1/auth/login", origin + ", " + origin, "", false, 403},
		{"POST", "/api/v1/auth/login", origin, "", false, 204},
		{"POST", "/api/v1/device/commands/c-1/receipt", "https://evil.example", "{}", false, 204},
		// Tana marshrut, Origin va sessiyadan oldin tekshiriladi.
		{"POST", "/api/v1/no-such", "", "{", false, 400},
		{"POST", "/api/v1/auth/login", "", strings.Repeat("a", BodyLimit+1), false, 413},
		{"GET", "/api/v1/me", "", "[", false, 400},
		{"GET", "/api/v1/no-such", "", "{", true, 0},
		{"GET", "/api/v1//me", "", "", true, 0},
		// Katta va buzuq tana ham uzatiladi: 413/400 ni Nest o‘zi beradi.
		{"POST", "/api/v1/sites", "", strings.Repeat("a", BodyLimit+1), true, 0},
	} {
		seen, fellBack = nil, ""
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set(CorrelationHeader, "mux-test")
		r.Header.Set("Content-Type", "application/json")
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		var next http.Handler
		if tc.fallback {
			next = fallback
		}
		w := httptest.NewRecorder()
		Mux(nil, origin, routes, next).ServeHTTP(w, r)
		if tc.fallback {
			// Uzatilgan so‘rovga Go sarlavha qo‘shmaydi va tanani o‘qimaydi.
			if fellBack != "body:"+tc.body || w.Header().Get(CorrelationHeader) != "" {
				t.Fatalf("%s %s: fallback chaqirilmadi", tc.method, tc.path)
			}
			continue
		}
		if w.Code != tc.status || w.Header().Get(CorrelationHeader) != "mux-test" || w.Header().Get("Allow") != "" {
			t.Fatalf("%s %s: HTTP %d %v %s", tc.method, tc.path, w.Code, w.Header(), w.Body)
		}
		if tc.status == 204 && (seen == nil || seen.CorrelationID != "mux-test" || seen.Actor != nil || seen.Session != nil ||
			strings.Contains(tc.path, "receipt") && seen.R.PathValue("commandId") != "c-1") {
			t.Fatalf("%s %s: kontekst %+v", tc.method, tc.path, seen)
		}
	}
}

// Ochiq manzil sozlanmagan bo‘lsa, o‘zgartiruvchi so‘rov bo‘sh Origin bilan ham o‘tmaydi.
func TestOriginFailsClosed(t *testing.T) {
	for _, header := range [][]string{nil, {""}} {
		r := httptest.NewRequest("POST", "/login", nil)
		r.Header["Origin"] = header
		w := httptest.NewRecorder()
		Mux(nil, "", []Route{{Method: "POST", Pattern: "/login", Public: true, Handle: func(c *Ctx) {}}}, nil).ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("%q: HTTP %d", header, w.Code)
		}
	}
}
