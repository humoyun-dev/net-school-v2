package main

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

func TestProfileUnavailableDatabase(t *testing.T) {
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	for _, tc := range []struct {
		method string
		cookie string
		status int
	}{
		{http.MethodPost, "", http.StatusNotFound},
		{http.MethodGet, "", http.StatusUnauthorized},
		{http.MethodHead, "lab-token", http.StatusInternalServerError},
	} {
		r := httptest.NewRequest(tc.method, "/api/v1/me", nil)
		r.Header.Set(httpx.CorrelationHeader, "profile-local")
		r.Header.Set("Cookie", "__Host-ns_sid="+tc.cookie)
		r.Header.Set("If-None-Match", "*")
		w := httptest.NewRecorder()
		routes(db, nil, "", nil).ServeHTTP(w, r)
		// Nest no-store sarlavhasini faqat handler ishlaganda qo‘yadi.
		if w.Code != tc.status || w.Header().Get(httpx.CorrelationHeader) != "profile-local" || w.Header().Get("Cache-Control") != "" {
			t.Fatalf("%s: HTTP %d, sarlavhalar %v", tc.method, w.Code, w.Header())
		}
		if tc.method == http.MethodHead && w.Body.Len() != 0 {
			t.Fatalf("HEAD tanasi: %d bayt", w.Body.Len())
		}
	}
}
