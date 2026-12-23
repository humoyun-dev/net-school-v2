package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
)

// Go mux’i ro‘yxatga olgan yo‘llar, go-routes.txt va pilot v1 shartnomasi aynan bir to‘plam (145).
func TestRouteCoverage(t *testing.T) {
	read := func(name string) []string {
		body, err := os.ReadFile("../../../../tests/migration/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Split(strings.TrimSpace(string(body)), "\n")
	}
	contract := slices.Sorted(slices.Values(read("v1-routes.txt")))
	if len(contract) != 145 {
		t.Fatalf("v1-routes.txt: %d yo‘l, kutilgan 145", len(contract))
	}
	if ported := slices.Sorted(slices.Values(read("go-routes.txt"))); !slices.Equal(ported, contract) {
		t.Errorf("go-routes.txt != v1-routes.txt: %s", difference(ported, contract))
	}
	// Yopiq baza: ishlovchi javob beradi, lekin hech narsa yozmaydi.
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	svc, err := newServices(db, settings{})
	if err != nil {
		t.Fatal(err)
	}
	mux := buildRoutes(db, &commands.Channels{}, settings{}, nil, svc)
	braces := regexp.MustCompile(`\{([A-Za-z0-9]+)\}`)
	var registered []string
	for _, rt := range svc.routes {
		registered = append(registered, rt.Method+" "+braces.ReplaceAllString(rt.Pattern, ":$1"))
	}
	slices.Sort(registered)
	// v1-routes.txt Express router ro‘yxati: WebSocket upgrade yo‘llari unda yo‘q. Birinchi uchtasi NestJS’da upgrade
	// ishlovchisi (thumbnail-ingest.ts, thumbnail-stream.ts); /device/messages/ws faqat Go’da (C05 WSS shlyuzi).
	sockets := []string{
		"GET /api/v1/device/thumbnails",
		"GET /api/v1/lessons/:lessonId/thumbnails/stream",
		"GET /api/v1/rooms/:roomId/thumbnails/stream",
		"GET /api/v1/device/messages/ws",
	}
	if want := slices.Sorted(slices.Values(append(sockets, contract...))); !slices.Equal(registered, want) {
		t.Errorf("Go mux != v1-routes.txt + WebSocket yo‘llari: %s", difference(registered, want))
	}
	param := regexp.MustCompile(`:[A-Za-z]+`)
	for _, line := range contract {
		method, path, _ := strings.Cut(line, " ")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, param.ReplaceAllString(path, "sample"), nil))
		if w.Code == http.StatusNotFound {
			t.Errorf("%s: Go’da ro‘yxatdan o‘tmagan", line)
		}
	}
}

// .NET o‘tishi (Cutover) imzosiz lock-state javobi 401 `unauthenticated` bo‘lsagina hubni sog‘lom deb sanaydi va Go helper’ni o‘chiradi.
func TestUnsignedLockStateIsUnauthenticated(t *testing.T) {
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	svc, err := newServices(db, settings{})
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	buildRoutes(db, &commands.Channels{}, settings{}, nil, svc).
		ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/device/helper/lock-state", nil))
	if w.Code != http.StatusUnauthorized || !strings.Contains(w.Body.String(), `"code":"unauthenticated"`) {
		t.Fatalf("HTTP %d %s", w.Code, w.Body.String())
	}
}

// difference ikki tartiblangan ro‘yxatning farqi: xato xabari uchun.
func difference(got, want []string) string {
	only := func(a, b []string) (out []string) {
		for _, v := range a {
			if !slices.Contains(b, v) {
				out = append(out, v)
			}
		}
		return out
	}
	return fmt.Sprintf("ortiqcha %q, yetishmaydi %q, soni %d/%d", only(got, want), only(want, got), len(got), len(want))
}

// Gibrid rejimda (Go’da MeshCentral yo‘q, orqada NestJS, egasi nest) MeshCentral’ga yoki NestJS sozlamasidagi paket
// omboriga bog‘liq yo‘llar NestJS’ga uzatiladi. `go` egasida Go o‘zi javob beradi: uzatilsa ochilgan sessiyaning
// remote.revoke qatorini hech kim bajarmasdi. go-routes.txt dagi HAR yo‘l tekshiriladi.
func TestHybridRoutesForwardToNest(t *testing.T) {
	raw, err := os.ReadFile("../../../../tests/migration/go-routes.txt")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	// Shartning o‘zi (nestOwned emas): yangi yo‘l qo‘shilsa son o‘zgaradi va guruhi ongli tanlanadi.
	nestPath := regexp.MustCompile(`/mesh-|remote-sessions|/power-(actions|schedules)|/software(/|-action)|/helper/packages/|/campus/packages/`)
	forwarded := 0
	for _, line := range lines {
		if nestPath.MatchString(line) {
			forwarded++
		}
	}
	// 12 mesh/remote, 9 quvvat, 9 software, 3 helper (software-action, natija, paket), 1 kampus paketi.
	if forwarded != 34 {
		t.Fatalf("NestJS’ga uzatiladigan yo‘llar: %d, kutilgan 34", forwarded)
	}
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	const forwardedStatus = http.StatusTeapot
	nest := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(forwardedStatus) })
	param := regexp.MustCompile(`:[A-Za-z]+`)
	for _, owner := range []struct {
		workersGo bool
		forwarded bool
	}{{false, true}, {true, false}} {
		cfg := settings{WorkersGo: owner.workersGo}
		svc, err := newServices(db, cfg)
		if err != nil {
			t.Fatal(err)
		}
		mux := buildRoutes(db, &commands.Channels{}, cfg, nest, svc)
		serve := func(line string) int {
			method, path, _ := strings.Cut(line, " ")
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest(method, param.ReplaceAllString(path, "sample"), nil))
			return w.Code
		}
		for _, line := range lines {
			want := owner.forwarded && nestPath.MatchString(line)
			if code := serve(line); (code == forwardedStatus) != want || code == http.StatusNotFound {
				t.Errorf("workersGo=%v %s: HTTP %d", owner.workersGo, line, code)
			}
		}
		// MeshCentral’ga bog‘liq bo‘lmagan qo‘shni yo‘l hech qachon uzatilmaydi.
		if code := serve("GET /api/v1/rooms/sample/devices"); code == forwardedStatus {
			t.Errorf("workersGo=%v: qurilmalar ro‘yxati uzatildi", owner.workersGo)
		}
	}
}
