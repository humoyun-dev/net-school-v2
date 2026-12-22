package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/campus"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
)

// username bootstrap.ts `USERNAME`.
var username = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,63}$`)

const passwordNote = "(parol faqat shu yerda ko'rsatiladi; birinchi kirishda almashtiriladi)"

// newPassword bir martalik parol va uning xeshi.
func newPassword() (string, string, error) {
	password := identity.OneTimePassword()
	hash, err := identity.HashPassword(password)
	return password, hash, err
}

// bootstrap bo‘sh hub’ni boshlang‘ich holatga keltiradi: tashkilot, site va org-wide admin.
func bootstrap(ctx context.Context, args []string, e cliEnv) (int, error) {
	v, err := parse(args, false, "org", "site", "admin", "display-name")
	if err != nil {
		return 1, err
	}
	org, site, admin := v["org"], v["site"], v["admin"]
	if org == "" || site == "" || !username.MatchString(admin) {
		fmt.Fprint(e.stdout, "usage: netschool-admin bootstrap --org <name> --site <name> --admin <username>\n")
		return 1, nil
	}
	displayName, ok := v["display-name"]
	if !ok {
		displayName = admin
	}
	password, hash, err := newPassword()
	if err != nil {
		return 1, err
	}
	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		return 1, err
	}
	defer tx.Rollback()
	var exists bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM organizations)`).Scan(&exists); err != nil {
		return 1, err
	}
	if exists {
		fmt.Fprint(e.stdout, "hub already has an organization; bootstrap refused\n")
		return 2, nil
	}
	var organizationID, userID string
	if err := tx.QueryRowContext(ctx, `INSERT INTO organizations (name) VALUES ($1) RETURNING id`, org).Scan(&organizationID); err != nil {
		return 1, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO sites (organization_id, name) VALUES ($1, $2)`, organizationID, site); err != nil {
		return 1, err
	}
	if err := tx.QueryRowContext(ctx, `INSERT INTO users (organization_id, username, display_name, password_hash, must_change_password)
		VALUES ($1, $2, $3, $4, true) RETURNING id`, organizationID, admin, displayName, hash).Scan(&userID); err != nil {
		return 1, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO role_assignments (organization_id, user_id, role) VALUES ($1, $2, 'school_admin')`,
		organizationID, userID); err != nil {
		return 1, err
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &organizationID, Action: "hub.bootstrap", TargetType: "user",
		TargetID: userID, Result: "succeeded", Details: map[string]any{"via": "cli"}}, uuid.New()); err != nil {
		return 1, err
	}
	if err := tx.Commit(); err != nil {
		return 1, err
	}
	fmt.Fprintf(e.stdout, "admin: %s\npassword: %s\n%s\n", admin, password, passwordNote)
	return 0, nil
}

// resetPassword oflayn tiklash: yangi bir martalik parol, qulf yechiladi, o‘chirilgan hisob qayta yoqiladi, barcha
// sessiyalar bekor.
func resetPassword(ctx context.Context, args []string, e cliEnv) (int, error) {
	if len(args) != 1 || args[0] == "" {
		fmt.Fprint(e.stdout, "usage: netschool-admin reset-password <username>\n")
		return 1, nil
	}
	password, hash, err := newPassword()
	if err != nil {
		return 1, err
	}
	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		return 1, err
	}
	defer tx.Rollback()
	var userID, organizationID string
	err = tx.QueryRowContext(ctx, `UPDATE users SET password_hash = $2, must_change_password = true, failed_login_count = 0,
		locked_until = NULL, disabled_at = NULL WHERE lower(username) = $1 RETURNING id, organization_id`,
		strings.ToLower(args[0]), hash).Scan(&userID, &organizationID)
	if errors.Is(err, sql.ErrNoRows) {
		fmt.Fprintf(e.stdout, "no such user: %s\n", args[0])
		return 1, nil
	}
	if err != nil {
		return 1, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM auth_sessions WHERE user_id = $1`, userID); err != nil {
		return 1, err
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &organizationID, Action: "auth.password_reset", TargetType: "user",
		TargetID: userID, Result: "succeeded", Details: map[string]any{"via": "cli"}}, uuid.New()); err != nil {
		return 1, err
	}
	if err := tx.Commit(); err != nil {
		return 1, err
	}
	fmt.Fprintf(e.stdout, "password: %s\n%s\n", password, passwordNote)
	return 0, nil
}

// meshAgentInstaller site uchun Windows MeshAgent o‘rnatuvchisi: guruh `NetSchool — <site>`.
func meshAgentInstaller(ctx context.Context, args []string, e cliEnv) (int, error) {
	v, err := parse(args, false, "site", "arch", "out")
	if err != nil {
		return 1, err
	}
	name, arch, out := v["site"], v["arch"], v["out"]
	if name == "" || out == "" || (arch != "x64" && arch != "arm64") {
		fmt.Fprint(e.stdout, "usage: netschool-admin mesh-agent-installer --site <name> --arch x64|arm64 --out <file>\n")
		return 1, nil
	}
	var siteID, organizationID, siteName string
	var domain sql.NullString
	err = e.db.QueryRowContext(ctx, `SELECT id, organization_id, name, mesh_domain_id FROM sites WHERE name = $1 LIMIT 1`, name).
		Scan(&siteID, &organizationID, &siteName, &domain)
	if errors.Is(err, sql.ErrNoRows) {
		fmt.Fprintf(e.stdout, "site not found: %s\n", name)
		return 1, nil
	}
	if err != nil {
		return 1, err
	}
	if e.meshAgents == nil {
		fmt.Fprint(e.stdout, "MeshCentral is not configured (MESHCENTRAL_URL, MESHCENTRAL_USERNAME, MESHCENTRAL_PASSWORD, MESHCENTRAL_CA)\n")
		return 2, nil
	}
	// Xizmat hisobi default domen’da: boshqa domen’li bino uchun guruh noto‘g‘ri domenga tushardi.
	if domain.Valid && domain.String != "" {
		fmt.Fprintf(e.stdout, "site %s uses MeshCentral domain \"%s\": only the default domain is supported\n", siteName, domain.String)
		return 2, nil
	}
	group := "NetSchool — " + siteName
	meshID, installer, err := e.meshAgents.Installer(ctx, group, arch)
	if err != nil {
		fmt.Fprintf(e.stdout, "MeshCentral could not provide the agent: %v\n"+
			"If the agent binary is missing, run `pnpm meshcentral:agents` and rebuild the meshcentral image.\n", err)
		return 2, nil
	}
	if err := os.WriteFile(out, installer, 0o666); err != nil {
		return 1, err
	}
	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		return 1, err
	}
	defer tx.Rollback()
	// Agent default domain’dagi guruhga o‘rnatiladi: site hali bog‘lanmagan bo‘lsa shu domain’ga bog‘lanadi.
	if !domain.Valid {
		if _, err := tx.ExecContext(ctx, `UPDATE sites SET mesh_domain_id = '' WHERE id = $1`, siteID); err != nil {
			return 1, err
		}
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &organizationID, SiteID: &siteID, Action: "mesh.agent_installer",
		TargetType: "site", TargetID: siteID, Result: "succeeded",
		Details: map[string]any{"via": "cli", "arch": arch, "meshid": meshID, "linkedDomain": !domain.Valid}}, uuid.New()); err != nil {
		return 1, err
	}
	if err := tx.Commit(); err != nil {
		return 1, err
	}
	fmt.Fprintf(e.stdout, "%s: %d bytes, group \"%s\", %s\n", out, len(installer), group, arch)
	return 0, nil
}

// campusJoin kampus hub’ini markazga bog‘laydi. shortcut: token NestJS’dagi kabi argv’da (`ps` ko‘radi); u bir martalik,
// boshqa kiritish usuli kerak bo‘lsa ikkala CLI’da birga qo‘shiladi.
func campusJoin(ctx context.Context, args []string, e cliEnv) (int, error) {
	v, err := parse(args, true, "token")
	if err != nil {
		return 1, err
	}
	if e.campus == nil {
		fmt.Fprint(e.stdout, "campus-join needs CENTRAL_URL, CENTRAL_CA_FILE and CAMPUS_KEY_FILE\n")
		return 1, nil
	}
	if v["token"] == "" {
		fmt.Fprint(e.stdout, "usage: netschool-admin campus-join --token <token>\n")
		return 1, nil
	}
	joined, err := campus.Join(ctx, e.db, *e.campus, v["token"])
	var already campus.AlreadyJoined
	var refused campus.Refused
	switch {
	case errors.As(err, &already):
		fmt.Fprintln(e.stdout, already)
		return 1, nil
	case errors.Is(err, campus.ErrKeyExists):
		fmt.Fprintf(e.stdout, "key file already exists: %s\n", e.campus.KeyFile)
		return 2, nil
	case errors.As(err, &refused):
		fmt.Fprintln(e.stdout, refused)
		return 2, nil
	case err != nil:
		return 1, err
	}
	fmt.Fprintf(e.stdout, "joined %s as campus hub %s\n", joined.OrganizationName, joined.HubID)
	return 0, nil
}
