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
