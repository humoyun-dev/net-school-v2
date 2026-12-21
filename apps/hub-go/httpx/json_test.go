package httpx

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"
)

func TestTime(t *testing.T) {
	at := time.Date(2026, 12, 21, 10, 0, 0, 123456000, time.FixedZone("UZT", 5*3600))
	got, err := json.Marshal(struct {
		At Time `json:"at"`
	}{Time(at)})
	if err != nil || string(got) != `{"at":"2026-12-21T05:00:00.123Z"}` {
		t.Fatalf("%s, %v", got, err)
	}
}

func TestSendJSON(t *testing.T) {
	// Kutilgan ETag Node’da Express formulasi bilan hisoblangan.
	const body, tag = `{"a":"<&>"}`, `W/"b-6rMCBMAeC7xC2b6o44Z4mUjXXC4"`
	v := struct {
		A string `json:"a"`
	}{"<&>"}
	for _, tc := range []struct {
		method, ifNoneMatch, extra string
		status, want               int
		sent                       string
	}{
		{"GET", "", "", 200, 200, body},
		{"HEAD", "", "", 200, 200, ""},
		{"GET", `"x" ,  ` + tag[2:] + " ", "", 200, 304, ""},
		{"GET", `"x" ` + tag[2:], "", 200, 200, body},
		{"HEAD", "*", "", 200, 304, ""},
		{"GET", tag, "Cache-Control", 200, 200, body},
		{"GET", tag, "If-Modified-Since", 200, 304, ""},
		{"GET", "", "If-Modified-Since", 200, 200, body},
		{"POST", "*", "", 200, 200, body},
		{"GET", "*", "", 404, 404, body},
	} {
		r := httptest.NewRequest(tc.method, "/", nil)
		r.Header.Set("If-None-Match", tc.ifNoneMatch)
		if tc.extra == "Cache-Control" {
			r.Header.Set(tc.extra, "max-age=0, no-cache")
		} else if tc.extra != "" {
			r.Header.Set(tc.extra, "Mon, 21 Dec 2026 05:00:00 GMT")
		}
		w := httptest.NewRecorder()
		SendJSON(w, r, tc.status, v)
		h := w.Header()
		if w.Code != tc.want || w.Body.String() != tc.sent || h.Get("ETag") != tag {
			t.Fatalf("%+v: HTTP %d %q %v", tc, w.Code, w.Body, h)
		}
		if tc.want == 304 && (h.Get("Content-Type") != "" || h.Get("Content-Length") != "") {
			t.Fatalf("%+v: 304 sarlavhalari %v", tc, h)
		}
		if tc.want != 304 && (h.Get("Content-Type") != "application/json; charset=utf-8" || h.Get("Content-Length") != "11") {
			t.Fatalf("%+v: sarlavhalar %v", tc, h)
		}
	}
}

func TestFail(t *testing.T) {
	for _, tc := range []struct {
		code, message, reason string
		status                int
		want                  string
	}{
		{"not_found", "", "", 404, `{"error":{"code":"not_found","message":"Not found","correlationId":"fail-test"}}`},
		{"conflict", "Busy", "lesson_active", 409, `{"error":{"code":"conflict","message":"Busy","reason":"lesson_active","correlationId":"fail-test"}}`},
		// Noma’lum kod WriteHeader(0) bilan qulamaydi: 500 internal.
		{"bogus", "Hidden", "why", 500, `{"error":{"code":"internal","message":"Internal error","correlationId":"fail-test"}}`},
	} {
		w := httptest.NewRecorder()
		w.Header().Set(CorrelationHeader, "fail-test")
		Fail(w, httptest.NewRequest("GET", "/", nil), tc.code, tc.message, tc.reason)
		if w.Code != tc.status || w.Body.String() != tc.want {
			t.Fatalf("HTTP %d %s", w.Code, w.Body)
		}
	}
}
