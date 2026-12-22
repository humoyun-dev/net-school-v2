package main

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
)

// go-routes.txt dagi har yo‘l Go’da bor va pilot v1 shartnomasidan olingan.
func TestRouteCoverage(t *testing.T) {
	read := func(name string) []string {
		body, err := os.ReadFile("../../../../tests/migration/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Split(strings.TrimSpace(string(body)), "\n")
	}
	contract := map[string]bool{}
	for _, line := range read("v1-routes.txt") {
		contract[line] = true
	}
	// Yopiq baza: ishlovchi javob beradi, lekin hech narsa yozmaydi.
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	mux := routes(db, &commands.Channels{}, "", nil)
	param := regexp.MustCompile(`:[A-Za-z]+`)
	for _, line := range read("go-routes.txt") {
		if !contract[line] {
			t.Errorf("%s: v1-routes.txt da yo‘q", line)
		}
		method, path, _ := strings.Cut(line, " ")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, param.ReplaceAllString(path, "sample"), nil))
		if w.Code == http.StatusNotFound {
			t.Errorf("%s: Go’da ro‘yxatdan o‘tmagan", line)
		}
	}
}

// Gibrid rejimda (Go’da MeshCentral yo‘q, orqada NestJS, egasi nest) MeshCentral va masofaviy sessiya yo‘llari NestJS’ga
// uzatiladi. `go` egasida Go o‘zi javob beradi: uzatilsa ochilgan sessiyaning remote.revoke qatorini hech kim bajarmasdi.
func TestMeshRoutesForwardToNest(t *testing.T) {
	raw, err := os.ReadFile("../../../../tests/migration/go-routes.txt")
	if err != nil {
		t.Fatal(err)
	}
	var mesh []string
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.Contains(line, "/mesh-") || strings.Contains(line, "remote-sessions") {
			mesh = append(mesh, line)
		}
	}
	if len(mesh) != 12 {
		t.Fatalf("MeshCentral yo‘llari: %d, kutilgan 12: %v", len(mesh), mesh)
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
		for _, line := range mesh {
			if code := serve(line); (code == forwardedStatus) != owner.forwarded || code == http.StatusNotFound {
				t.Errorf("workersGo=%v %s: HTTP %d", owner.workersGo, line, code)
			}
		}
		// MeshCentral’ga bog‘liq bo‘lmagan qo‘shni yo‘l hech qachon uzatilmaydi.
		if code := serve("GET /api/v1/rooms/sample/devices"); code == forwardedStatus {
			t.Errorf("workersGo=%v: qurilmalar ro‘yxati uzatildi", owner.workersGo)
		}
	}
}
