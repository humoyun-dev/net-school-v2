package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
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
