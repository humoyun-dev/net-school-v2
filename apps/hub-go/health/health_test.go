package health

import (
	"database/sql"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	_ "github.com/lib/pq"
)

func TestV1Health(t *testing.T) {
	conn := os.Getenv("TEST_DATABASE_URL")
	if conn == "" {
		t.Fatal("TEST_DATABASE_URL: alohida PostgreSQL sinov bazasi kerak")
	}
	db, err := sql.Open("postgres", conn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	data, err := os.ReadFile("../../../tests/migration/healthz.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures map[string]struct {
		HTTP int
		Body map[string]string
	}
	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatal(err)
	}
	now := time.UnixMilli(1_800_000_000_000)
	seen := map[string]bool{}
	check := func(name string, db rowReader, mesh func() bool, campus bool, at time.Time) {
		t.Helper()
		seen[name] = true
		want := fixtures[name]
		mux := http.NewServeMux()
		mux.HandleFunc("GET /api/v1/healthz", Handler(db, mesh, campus, func() time.Time { return at }))
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/v1/healthz", nil))
		var got map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if w.Code != want.HTTP || !maps.Equal(got, want.Body) || w.Header().Get("Content-Type") != "application/json" {
			t.Fatalf("%s: HTTP %d %v, want %d %v", name, w.Code, got, want.HTTP, want.Body)
		}
	}

	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("create temporary table central_link(last_sync_at timestamptz)")
	check("standalone", tx, nil, false, now)
	check("meshUp", tx, func() bool { return true }, false, now)
	check("meshDown", tx, func() bool { return false }, false, now)
	check("campusStale", tx, nil, true, now)
	exec("insert into central_link values (null)")
	check("campusStale", tx, nil, true, now)
	exec("update central_link set last_sync_at = $1", now)
	check("campusFresh", tx, nil, true, now.Add(180*time.Second))
	check("campusStale", tx, nil, true, now.Add(180*time.Second+time.Millisecond))
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	check("dbDown", tx, nil, false, now)
	check("campusDbDown", tx, nil, true, now)
	if len(seen) != len(fixtures) {
		t.Fatal("Har bir namuna Go serverida sinalishi kerak")
	}
}
