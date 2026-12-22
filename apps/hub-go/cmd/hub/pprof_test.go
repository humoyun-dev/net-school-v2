package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
)

func TestPprofListensOnLoopbackOnly(t *testing.T) {
	// Profil ichki holatni ko‘rsatadi: tashqi yoki noaniq manzil bilan hub ishga tushmaydi.
	for _, addr := range []string{"0.0.0.0:0", ":0", "10.1.2.3:6060", "localhost:0", "127.0.0.1"} {
		if _, stop, err := startPprof(addr); err == nil {
			stop()
			t.Errorf("%q qabul qilindi", addr)
		}
	}
	if bound, stop, err := startPprof(""); err != nil || bound != "" {
		t.Fatalf("bo‘sh manzil: %q, %v", bound, err)
	} else {
		stop()
	}

	bound, stop, err := startPprof("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	res, err := http.Get("http://" + bound + "/debug/pprof/profile?seconds=1")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil || res.StatusCode != http.StatusOK || len(body) == 0 {
		t.Fatalf("profil: %d, %d bayt, %v", res.StatusCode, len(body), err)
	}
}

// net/http/pprof o‘zini DefaultServeMux ga yozadi: hubning ochiq porti uni bermasligi shart.
func TestPublicRoutesDoNotServePprof(t *testing.T) {
	handler := routes(nil, &commands.Channels{}, "https://hub.test", nil)
	for _, path := range []string{"/debug/pprof/", "/debug/pprof/profile", "/debug/pprof/heap"} {
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, path, nil))
		if res.Code != http.StatusNotFound {
			t.Errorf("%s: %d", path, res.Code)
		}
	}
}
