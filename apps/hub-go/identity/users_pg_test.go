package identity

import (
	"database/sql"
	"errors"
	"slices"
	"sync"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// orgAdmin tashkilotga org darajasidagi admin qo‘shadi va uning aktorini qaytaradi.
func orgAdmin(t *testing.T, db *sql.DB, orgID, name string) *access.Actor {
	t.Helper()
	var id string
	if err := db.QueryRow(`INSERT INTO users (organization_id, username, display_name, password_hash) VALUES ($1, $2, $2, 'x') RETURNING id`, orgID, name).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO role_assignments (organization_id, user_id, role) VALUES ($1, $2, 'school_admin')`, orgID, id); err != nil {
		t.Fatal(err)
	}
	return &access.Actor{UserID: id, OrganizationID: orgID, Assignments: []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: orgID}}}
}

// Ikki org admin bir-birini bir vaqtda o‘chirsa, bittasi faol qoladi (FOR UPDATE sanog‘i).
func TestMutualDisableKeepsOneAdmin(t *testing.T) {
	db := testdb.New(t)
	orgID, _ := seedAccount(t, db, "seed")
	first, second := orgAdmin(t, db, orgID, "admin-1"), orgAdmin(t, db, orgID, "admin-2")
	svc := &Users{DB: db}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, pair := range [][2]*access.Actor{{first, second}, {second, first}} {
		wg.Go(func() { _, errs[i] = svc.SetDisabled(t.Context(), pair[0], "corr-race", pair[1].UserID, true) })
	}
	wg.Wait()
	var conflict *httpx.APIError
	if (errs[0] == nil) == (errs[1] == nil) || !errors.As(errors.Join(errs...), &conflict) || conflict.Reason != "last_org_admin" {
		t.Fatalf("bittasi muvaffaqiyatli, bittasi last_org_admin bo‘lishi kerak: %v", errs)
	}
	var enabled int
	db.QueryRow(`SELECT count(*) FROM users WHERE organization_id = $1 AND username LIKE 'admin-%' AND disabled_at IS NULL`, orgID).Scan(&enabled)
	if enabled != 1 {
		t.Fatalf("faol adminlar: %d", enabled)
	}
}

// Yaratishda har sayt uchun bittadan audit yozuvi; takroriy rol va nom 409; aktor tashkilotiga bog‘liq bo‘lmagan sayt 403.
func TestCreateUserAudit(t *testing.T) {
	db := testdb.New(t)
	orgID, _ := seedAccount(t, db, "seed")
	admin := orgAdmin(t, db, orgID, "admin-1")
	var site1, site2, foreign string
	db.QueryRow(`INSERT INTO sites (organization_id, name) VALUES ($1, 'A') RETURNING id`, orgID).Scan(&site1)
	db.QueryRow(`INSERT INTO sites (organization_id, name) VALUES ($1, 'B') RETURNING id`, orgID).Scan(&site2)
	otherOrg, _ := seedAccount(t, db, "other")
	db.QueryRow(`INSERT INTO sites (organization_id, name) VALUES ($1, 'C') RETURNING id`, otherOrg).Scan(&foreign)
	svc := &Users{DB: db}
	ctx := t.Context()
	in := CreateUser{Username: "NewTeacher", DisplayName: "Yangi", Password: "Boshlangich-parol-1", Roles: []RoleInput{
		{Role: "teacher", SiteID: &site1}, {Role: "it_support", SiteID: &site1}, {Role: "teacher", SiteID: &site2}}}
	user, err := svc.Create(ctx, admin, "corr-create", in)
	if err != nil || user.Username != "newteacher" || !user.MustChangePassword || len(user.Roles) != 3 {
		t.Fatalf("%+v %v", user, err)
	}
	var sites []string
	rows, _ := db.Query(`SELECT site_id FROM audit_events WHERE action = 'user.create' AND correlation_id = 'corr-create' ORDER BY site_id`)
	for rows.Next() {
		var s string
		rows.Scan(&s)
		sites = append(sites, s)
	}
	rows.Close()
	if !slices.Equal(sites, sortedPair(site1, site2)) {
		t.Fatalf("audit saytlari %v", sites)
	}
	var conflict *httpx.APIError
	if _, err := svc.Create(ctx, admin, "corr-dup", in); !errors.As(err, &conflict) || conflict.Reason != "username_taken" {
		t.Fatalf("takroriy nom: %v", err)
	}
	in.Username = "other-teacher"
	in.Roles = []RoleInput{{Role: "teacher", SiteID: &foreign}}
	if _, err := svc.Create(ctx, admin, "corr-foreign", in); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("begona sayt: %v", err)
	}
	var denied int
	db.QueryRow(`SELECT count(*) FROM audit_events WHERE correlation_id = 'corr-foreign' AND result = 'denied' AND action = 'role.assign' AND target_id = 'other-teacher'`).Scan(&denied)
	if denied != 1 {
		t.Fatal("rad etish audit’i yozilmadi")
	}
}

func sortedPair(a, b string) []string {
	if a > b {
		a, b = b, a
	}
	return []string{a, b}
}
