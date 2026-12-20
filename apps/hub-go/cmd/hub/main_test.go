package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

func TestCorrelationID(t *testing.T) {
	uuid := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	seen := map[string]bool{}
	for _, values := range [][]string{nil, {""}, {"1234567"}, {strings.Repeat("a", 65)}, {"invalid!"}, {"12345678", "abcdefgh"}} {
		header := http.Header{}
		for _, value := range values {
			header.Add(correlationHeader, value)
		}
		id := correlationID(header)
		if !uuid.MatchString(id) || seen[id] {
			t.Fatalf("%q uchun yangi UUIDv4 kutilgan, olindi %q", values, id)
		}
		seen[id] = true
	}
	for _, value := range []string{"Az-12345", strings.Repeat("Z", 64)} {
		header := http.Header{}
		header.Set(correlationHeader, value)
		if id := correlationID(header); id != value {
			t.Fatalf("%q o‘rniga %q qaytdi", value, id)
		}
	}
}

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
	mux := routes(db, nil)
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
				r.Header.Set(correlationHeader, "health-probe")
				r.Header.Set("If-None-Match", tc.ifNoneMatch)
				r.Header.Set("Cache-Control", tc.cacheControl)
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, r)
				h := w.Header()
				if h.Get(correlationHeader) != "health-probe" || h.Get("ETag") != want.tag {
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
	mux := routes(nil, nil)
	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"} {
		r := httptest.NewRequest(method, "/api/v1/healthz", nil)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		id := w.Header().Get(correlationHeader)
		body := fmt.Sprintf(`{"error":{"code":"not_found","message":"Not found","correlationId":%q}}`, id)
		if id == "" || w.Code != 404 || w.Header().Get("Allow") != "" || w.Body.String() != body {
			t.Fatalf("%s: HTTP %d, %v, %q", method, w.Code, w.Header(), w.Body)
		}
	}
}
