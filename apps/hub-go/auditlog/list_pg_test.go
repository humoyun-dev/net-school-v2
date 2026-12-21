package auditlog

import (
	"errors"
	"net/url"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

func TestListPagesScopesAndFilters(t *testing.T) {
	db := testdb.New(t)
	var org, site, other, admin string
	db.QueryRow(`INSERT INTO organizations (name) VALUES ('M') RETURNING id`).Scan(&org)
	db.QueryRow(`INSERT INTO sites (organization_id, name) VALUES ($1, 'A') RETURNING id`, org).Scan(&site)
	db.QueryRow(`INSERT INTO sites (organization_id, name) VALUES ($1, 'B') RETURNING id`, org).Scan(&other)
	db.QueryRow(`INSERT INTO users (organization_id, username, display_name, password_hash) VALUES ($1, 'u', 'Ustoz', 'x') RETURNING id`, org).Scan(&admin)
	// Bir millisekundda mikrosekundlari farqli to‘rtta yozuv (cursor mikrosekundni yo‘qotmasligi kerak) va turli amallar.
	for i, row := range []struct{ at, action, site string }{
		{"10:00:00.000100", "room.update", site}, {"10:00:00.000200", "remote_session.start", site},
		{"10:00:00.000300", "room.create", other}, {"10:00:00.000400", "power.request", site},
	} {
		if _, err := db.Exec(`INSERT INTO audit_events (organization_id, site_id, actor_user_id, action, result, correlation_id, at, details)
			VALUES ($1, $2, $3, $4, 'succeeded', $5, ('2026-10-02 ' || $6 || '+00')::timestamptz, '{"b": {"y": 1, "x": [1, 2.50]}, "a": "<&>"}')`,
			org, row.site, admin, row.action, "micro-"+string(rune('0'+i)), row.at); err != nil {
			t.Fatal(err)
		}
	}
	orgAdmin := &access.Actor{UserID: admin, OrganizationID: org, Assignments: []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: org}}}
	r := &Reader{DB: db}
	list := func(raw string, a *access.Actor) (*Page, error) {
		v, _ := url.ParseQuery(raw)
		return r.List(t.Context(), a, "corr-list", v)
	}
	var seen []string
	next := ""
	for range 10 {
		page, err := list("limit=1&before="+next, orgAdmin)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range page.Events {
			if e.CorrelationID[:5] == "micro" {
				seen = append(seen, e.CorrelationID)
			}
			if e.ActorName == nil || *e.ActorName != "Ustoz" {
				t.Fatalf("actorName: %v", e.ActorName)
			}
		}
		if page.NextCursor == nil {
			break
		}
		next = *page.NextCursor
	}
	if len(seen) != 4 || seen[0] != "micro-3" || seen[3] != "micro-0" {
		t.Fatalf("mikrosekund tartibi: %v", seen)
	}
	page, _ := list("action=remote_session.*,power.request&limit=50", orgAdmin)
	if len(page.Events) != 2 || page.NextCursor != nil {
		t.Fatalf("action filtri: %d", len(page.Events))
	}
	// jsonb tartibi (uzunlik bo‘yicha) va Number formatlash JS bilan bir xil.
	if raw, _ := jsonord.Marshal(page.Events[0].Details); string(raw) != `{"a":"<&>","b":{"x":[1,2.5],"y":1}}` {
		t.Fatalf("details: %s", raw)
	}
	if page, _ = list("siteId="+other, orgAdmin); len(page.Events) != 1 || page.Events[0].Action != "room.create" {
		t.Fatalf("sayt filtri: %+v", page.Events)
	}
	if page, _ = list("limit=2", orgAdmin); len(page.Events) != 2 || page.NextCursor == nil {
		t.Fatal("ikkita yozuv va cursor kerak")
	}
	siteAdmin := &access.Actor{UserID: admin, OrganizationID: org, Assignments: []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: org, SiteID: &site}}}
	if _, err := list("", siteAdmin); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("sayt admini saytsiz o‘qiy olmaydi: %v", err)
	}
	var denied int
	db.QueryRow(`SELECT count(*) FROM audit_events WHERE action = 'audit.read' AND result = 'denied' AND target_type = 'site' AND target_id = '*' AND site_id IS NULL`).Scan(&denied)
	if denied != 1 {
		t.Fatalf("audit.read rad etish auditi: %d", denied)
	}
	// Yaroqsiz cursor avval ruxsat tekshiruvidan o‘tadi: ruxsatsiz aktor 403, ruxsatli 400.
	if _, err := list("before=garbage", siteAdmin); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("403 avval: %v", err)
	}
	if _, err := list("before=garbage", orgAdmin); err != httpx.Validation {
		t.Fatalf("400: %v", err)
	}
}
