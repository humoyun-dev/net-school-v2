package main

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSessionCookie(t *testing.T) {
	for _, tc := range []struct {
		lines []string
		want  string
	}{
		{nil, ""},
		{[]string{"s=other; __Host-ns_sid = value ; x=1"}, "value"},
		{[]string{"other=value", "__Host-ns_sid=first; __Host-ns_sid=second"}, "first"},
		{[]string{"__Host-ns_sid=; __Host-ns_sid=second"}, ""},
		{[]string{`__Host-ns_sid="quoted%20value"`}, `"quoted%20value"`},
		{[]string{"__host-ns_sid=other"}, ""},
	} {
		h := http.Header{"Cookie": tc.lines}
		if got := sessionToken(h); got != tc.want {
			t.Errorf("cookie: %q, kutilgan %q", got, tc.want)
		}
	}
}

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
		r.Header.Set(correlationHeader, "profile-local")
		r.Header.Set("Cookie", "__Host-ns_sid="+tc.cookie)
		r.Header.Set("If-None-Match", "*")
		w := httptest.NewRecorder()
		routes(db, nil).ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get(correlationHeader) != "profile-local" || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: HTTP %d, sarlavhalar %v", tc.method, w.Code, w.Header())
		}
		if tc.method == http.MethodHead && w.Body.Len() != 0 {
			t.Fatalf("HEAD tanasi: %d bayt", w.Body.Len())
		}
	}
}
