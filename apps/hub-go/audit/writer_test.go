package audit

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

func scrubbed(t *testing.T, in string) string {
	t.Helper()
	var details map[string]any
	if err := json.Unmarshal([]byte(in), &details); err != nil {
		t.Fatal(err)
	}
	out, err := detailsJSON(details)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func TestScrub(t *testing.T) {
	for in, want := range map[string]string{
		`{"a":{"Password":1,"b":2}}`:                           `{"a":{"b":2}}`,
		`{"list":[{"token":1,"x":2}],"clientSecret":"s"}`:      `{"list":[{"x":2}]}`,
		`{"Set-Cookie":"c","ok":true,"n":null,"d":{}}`:         `{"d":{},"n":null,"ok":true}`,
		`{"a":[[{"authToken":1,"keep":"password in value"}]]}`: `{"a":[[{"keep":"password in value"}]]}`,
	} {
		if got := scrubbed(t, in); got != want {
			t.Errorf("%s: %s, kutilgan %s", in, got, want)
		}
	}
	if out, err := detailsJSON(nil); err != nil || string(out) != "{}" {
		t.Fatalf("bo‘sh details: %s %v", out, err)
	}
}

// Hajm JSON.stringify baytlari bilan o‘lchanadi: < > & va U+2028 escape qilinmaydi.
func TestDetailsLimit(t *testing.T) {
	for _, tc := range []struct {
		fill      string
		n         int
		truncated bool
	}{
		{"a", 4088, false},
		{"a", 4089, true},
		{"<", 4088, false},
		{" ", 1362, false},
		{"é", 2044, false},
		{"é", 2045, true},
	} {
		in := `{"k":"` + strings.Repeat(tc.fill, tc.n) + `"}`
		got := scrubbed(t, in)
		if (got == `{"truncated":true}`) != tc.truncated {
			t.Errorf("%q x %d: truncated=%v", tc.fill, tc.n, !tc.truncated)
		}
	}
}

func TestWrite(t *testing.T) {
	db := testdb.New(t)
	org, user := testdb.OrgUser(t, db)
	site := "7c0c3a2e-0000-4000-8000-0000000000aa"
	write := func(e Entry, correlation string) {
		t.Helper()
		tx, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := Write(t.Context(), tx, e, correlation); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	write(Entry{OrganizationID: &org, SiteID: &site, ActorUserID: &user, Action: "lesson.start", TargetType: "lesson",
		TargetID: "L1", Result: "succeeded", Details: map[string]any{"title": "Fizika", "password": "x", "n": 3}}, "corr-1")
	write(Entry{Action: "auth.login", Result: "failed"}, "corr-2")
	write(Entry{OrganizationID: &org, Action: "x.big", Result: "allowed",
		Details: map[string]any{"k": strings.Repeat("a", 5000)}}, "corr-3")

	type row struct {
		org, site, actor, targetType, targetID *string
		result, corr, details                  string
		pending                                bool
	}
	read := func(corr string) row {
		t.Helper()
		var r row
		err := db.QueryRow(`SELECT organization_id, site_id, actor_user_id, target_type, target_id, result, correlation_id,
			details::text, campus_pending FROM audit_events WHERE correlation_id = $1`, corr).
			Scan(&r.org, &r.site, &r.actor, &r.targetType, &r.targetID, &r.result, &r.corr, &r.details, &r.pending)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	r := read("corr-1")
	if *r.org != org || *r.site != site || *r.actor != user || *r.targetType != "lesson" || *r.targetID != "L1" ||
		r.result != "succeeded" || r.details != `{"n": 3, "title": "Fizika"}` || !r.pending {
		t.Errorf("corr-1: %+v details %s", r, r.details)
	}
	r = read("corr-2")
	if r.org != nil || r.site != nil || r.actor != nil || r.targetType != nil || r.targetID != nil || r.details != `{}` {
		t.Errorf("corr-2: %+v", r)
	}
	if r = read("corr-3"); r.details != `{"truncated": true}` {
		t.Errorf("corr-3: %s", r.details)
	}
}
