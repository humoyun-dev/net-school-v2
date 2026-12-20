package main

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lib/pq"
)

func TestMessageWake(t *testing.T) {
	first := &messageSession{wake: make(chan struct{}, 1)}
	second := &messageSession{wake: make(chan struct{}, 1)}
	channels := messageChannels{devices: map[string]*messageSession{"a": first, "b": second}}
	notify := make(chan *pq.Notification, 4)
	notify <- &pq.Notification{Extra: "unknown"}
	notify <- &pq.Notification{Extra: "a"}
	notify <- &pq.Notification{Extra: "a"}
	close(notify)
	channels.listen(notify)
	if len(first.wake) != 1 || len(second.wake) != 0 {
		t.Fatal("takroriy ishora yoki begona qurilma uyg'ondi")
	}
	notify = make(chan *pq.Notification, 1)
	notify <- nil
	close(notify)
	channels.listen(notify)
	if len(first.wake) != 1 || len(second.wake) != 1 {
		t.Fatal("qayta obunada barcha sessiyalar navbatni o'qishi kerak")
	}
}

func TestMessageRouteBoundaries(t *testing.T) {
	const receipt = "/api/v1/device/commands/123/receipt"
	for _, tc := range []struct {
		method, path, body, media string
		enabled                   bool
		status                    int
	}{
		{"POST", receipt, "{}", "application/json", false, 404},
		{"GET", "/api/v1/device/messages/ws", "", "", false, 404},
		{"GET", "/api/v1/device/messages/ws", "", "", true, 400},
		{"GET", receipt, "", "", true, 404},
		{"POST", receipt, strings.Repeat("a", 65537), "application/json", true, 413},
		{"POST", receipt, "{", "application/json", true, 400},
		{"POST", receipt, "{}", "text/plain", true, 401},
		{"POST", receipt, "{}", "application/json", true, 401},
	} {
		var channels *messageChannels
		if tc.enabled {
			channels = &messageChannels{}
		}
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.media)
		w := httptest.NewRecorder()
		routes(nil, channels).ServeHTTP(w, r)
		if w.Code != tc.status || (tc.enabled && w.Header().Get(correlationHeader) == "") {
			t.Errorf("%s %s: HTTP %d", tc.method, tc.path, w.Code)
		}
	}
}
