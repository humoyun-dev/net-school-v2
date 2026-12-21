package commands

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

func TestMessageWake(t *testing.T) {
	first := make(chan struct{}, 1)
	second := make(chan struct{}, 1)
	poll := make(chan struct{}, 1)
	var channels Channels
	removeFirst := channels.subscribe("a", "first", first)
	channels.subscribe("b", "second", second)
	channels.subscribe("a", "", poll)
	channels.Wake("unknown")
	channels.Wake("a")
	channels.Wake("a")
	if len(first) != 1 || len(poll) != 1 || len(second) != 0 {
		t.Fatal("takroriy ishora yoki begona qurilma uyg'ondi")
	}
	channels.WakeAll()
	if len(first) != 1 || len(second) != 1 {
		t.Fatal("qayta obunada barcha sessiyalar navbatni o'qishi kerak")
	}
	third := make(chan struct{}, 1)
	channels.subscribe("a", "third", third)
	removeFirst()
	channels.Wake("a")
	if len(third) != 1 {
		t.Fatal("eski socketning yopilishi yangi obunani o‘chirdi")
	}
}

func TestMessageRouteBoundaries(t *testing.T) {
	const receipt = "/api/v1/device/commands/123/receipt"
	for _, tc := range []struct {
		method, path, body, media string
		status                    int
	}{
		{"GET", "/api/v1/device/messages/ws", "", "", 400},
		{"GET", receipt, "", "", 404},
		{"POST", receipt, strings.Repeat("a", 65537), "application/json", 413},
		{"POST", receipt, "{", "application/json", 400},
		{"POST", receipt, "{}", "text/plain", 401},
		{"GET", "/api/v1/device/commands", "", "", 401},
		{"POST", "/api/v1/device/commands", "{}", "application/json", 404},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.media)
		w := httptest.NewRecorder()
		httpx.Mux(nil, "", Routes(Deps{}), nil).ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get(httpx.CorrelationHeader) == "" {
			t.Errorf("%s %s: HTTP %d", tc.method, tc.path, w.Code)
		}
	}
}

// parseWait `z.coerce.number().int().min(0).max(25).default(0)` (JS Number qoidasi bilan).
func TestParseWait(t *testing.T) {
	for _, tc := range []struct {
		values []string
		wait   int
		ok     bool
	}{
		{nil, 0, true}, {[]string{""}, 0, true}, {[]string{" 5 "}, 5, true}, {[]string{"1e1"}, 10, true},
		{[]string{"0x10"}, 16, true}, {[]string{"25"}, 25, true}, {[]string{"-0"}, 0, true},
		{[]string{"26"}, 0, false}, {[]string{"-1"}, 0, false}, {[]string{"1.5"}, 0, false}, {[]string{"abc"}, 0, false},
		{[]string{"Infinity"}, 0, false}, {[]string{"5", "5"}, 0, false},
	} {
		if wait, ok := parseWait(tc.values); ok != tc.ok || ok && wait != tc.wait {
			t.Errorf("%q: %d %v", tc.values, wait, ok)
		}
	}
}
