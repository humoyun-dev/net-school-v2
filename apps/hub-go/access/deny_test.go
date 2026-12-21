package access

import (
	"errors"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

func TestRequire(t *testing.T) {
	db := testdb.New(t)
	org, user := testdb.OrgUser(t, db)
	site := "7c0c3a2e-0000-4000-8000-0000000000aa"
	teacher := &Actor{UserID: user, OrganizationID: org, Assignments: []Assignment{{Role: "teacher", OrganizationID: org, SiteID: &site}}}
	on := audit.Target{TargetType: "device", TargetID: "D1"}
	denied := func(corr string) (n int, siteID *string, details string) {
		t.Helper()
		err := db.QueryRow(`SELECT count(*), max(site_id::text), coalesce(max(details::text), '') FROM audit_events
			WHERE correlation_id = $1 AND result = 'denied' AND action = 'device.manage' AND actor_user_id = $2
			AND organization_id = $3 AND target_type = 'device' AND target_id = 'D1'`, corr, user, org).Scan(&n, &siteID, &details)
		if err != nil {
			t.Fatal(err)
		}
		return n, siteID, details
	}

	// Ruxsat berilsa audit yozilmaydi.
	if err := Require(t.Context(), db, teacher, "c-site", "site.read", Target{OrganizationID: org, SiteID: &site}, on); err != nil {
		t.Fatalf("site.read rad etildi: %v", err)
	}
	if n, _, _ := denied("c-site"); n != 0 {
		t.Fatal("ruxsat berilganda audit yozildi")
	}

	// Rad etish: ErrDenied va alohida tranzaksiyada commit bo‘lgan denied qatori, nishon sayti bilan.
	err := Require(t.Context(), db, teacher, "c-deny", "device.manage", Target{OrganizationID: org, SiteID: &site}, on)
	if !errors.Is(err, ErrDenied) {
		t.Fatalf("xato %v", err)
	}
	if n, siteID, details := denied("c-deny"); n != 1 || siteID == nil || *siteID != site || details != `{}` {
		t.Fatalf("denied qatori: %d %v %s", n, siteID, details)
	}

	// Sayt yo‘q bo‘lsa site_id NULL; Deny topilmagan obyekt uchun shu yozuvni yozadi.
	if err := Deny(t.Context(), db, teacher, "c-nosite", "device.manage", on, nil); !errors.Is(err, ErrDenied) {
		t.Fatalf("xato %v", err)
	}
	if n, siteID, _ := denied("c-nosite"); n != 1 || siteID != nil {
		t.Fatalf("saytsiz denied qatori: %d %v", n, siteID)
	}

	// Sessiyasiz aktor.
	if err := Require(t.Context(), db, nil, "c-anon", "device.read", Target{OrganizationID: org}, on); !errors.Is(err, ErrUnauthenticated) {
		t.Fatalf("xato %v", err)
	}
}
