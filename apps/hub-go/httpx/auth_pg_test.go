package httpx

import (
	"net/http/httptest"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// Parol almashtirish talabi va o‘chirilgan hisob AuthGuard’dagi kabi ishlaydi.
func TestSessionGuard(t *testing.T) {
	db := testdb.New(t)
	var org, reset, session string
	err := db.QueryRow(`
		WITH o AS (INSERT INTO organizations (name) VALUES ('sinov') RETURNING id),
		u AS (INSERT INTO users (organization_id, username, display_name, password_hash, must_change_password)
			SELECT id, 'reset', 'Reset', 'fixture', true FROM o RETURNING id, organization_id),
		r AS (INSERT INTO role_assignments (user_id, organization_id, role) SELECT id, organization_id, 'school_admin' FROM u)
		SELECT organization_id, id FROM u`).Scan(&org, &reset)
	if err != nil {
		t.Fatal(err)
	}
	err = db.QueryRow(`
		INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at)
		VALUES ($1, sha256(convert_to('reset-token', 'UTF8')), now(), now() + interval '1 hour') RETURNING id`, reset).Scan(&session)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`
		WITH u AS (INSERT INTO users (organization_id, username, display_name, password_hash, disabled_at)
			VALUES ($1, 'gone', 'Gone', 'fixture', now()) RETURNING id)
		INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at)
		SELECT id, sha256(convert_to('gone-token', 'UTF8')), now(), now() + interval '1 hour' FROM u`, org)
	if err != nil {
		t.Fatal(err)
	}
	var seen *Ctx
	handle := func(c *Ctx) { seen = c; c.W.WriteHeader(204) }
	mux := Mux(db, "", []Route{
		{Method: "GET", Pattern: "/me", AllowDuringPasswordChange: true, Handle: handle},
		{Method: "GET", Pattern: "/sites", Handle: handle},
	}, nil)
	for _, tc := range []struct {
		path, token string
		status      int
	}{
		{"/sites", "reset-token", 403},
		{"/me", "gone-token", 401},
		{"/me", "reset-token", 204},
	} {
		seen = nil
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Header.Set("Cookie", "__Host-ns_sid="+tc.token)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("%s %s: HTTP %d %s", tc.path, tc.token, w.Code, w.Body)
		}
	}
	want := access.Actor{UserID: reset, OrganizationID: org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: org}}, RoomIDs: []string{}}
	a := seen.Actor
	if a == nil || a.UserID != want.UserID || a.OrganizationID != org || len(a.Assignments) != 1 || a.Assignments[0] != want.Assignments[0] ||
		a.RoomIDs == nil || len(a.RoomIDs) != 0 || seen.SessionID != session || seen.Session.User.Username != "reset" {
		t.Fatalf("kontekst: %+v %+v", seen, a)
	}
	var left int
	if err := db.QueryRow("SELECT count(*) FROM auth_sessions").Scan(&left); err != nil || left != 1 {
		t.Fatalf("o‘chirilgan hisob sessiyasi qoldi: %d %v", left, err)
	}
}
