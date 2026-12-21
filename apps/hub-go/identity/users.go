package identity

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/lib/pq"
)

// ConflictError 409 conflict: Nest ApiError('conflict', message, reason).
type ConflictError struct{ Message, Reason string }

func (e *ConflictError) Error() string { return "identity: conflict " + e.Reason }

// RoleView users.ts present() dagi roles elementi.
type RoleView struct {
	ID     string  `json:"id"`
	Role   string  `json:"role"`
	SiteID *string `json:"siteId"`
}

// User maydonlar tartibi Nest present() dagidek (ETag shunga bog‘liq).
type User struct {
	ID                 string     `json:"id"`
	Username           string     `json:"username"`
	DisplayName        string     `json:"displayName"`
	MustChangePassword bool       `json:"mustChangePassword"`
	Disabled           bool       `json:"disabled"`
	Roles              []RoleView `json:"roles"`
}

// RoleInput roleInputSchema: school_admin’dan boshqa rol sayt talab qiladi (tekshiruv handler’da).
type RoleInput struct {
	Role   string  `json:"role"`
	SiteID *string `json:"siteId"`
}

type CreateUser struct {
	Username, DisplayName, Password string
	Roles                           []RoleInput
}

// Users users.service.ts. Har metod aktorni va correlation ID’ni oladi; rad etish audit’ga yozilib access.ErrDenied qaytadi.
type Users struct {
	DB  *sql.DB
	Now func() time.Time
}

type userRow struct {
	ID, OrganizationID, Username, DisplayName string
	MustChangePassword                        bool
	DisabledAt                                sql.NullTime
}

const userColumns = `id, organization_id, username, display_name, must_change_password, disabled_at`

func scanUser(row interface{ Scan(...any) error }) (*userRow, error) {
	var u userRow
	err := row.Scan(&u.ID, &u.OrganizationID, &u.Username, &u.DisplayName, &u.MustChangePassword, &u.DisabledAt)
	return &u, err
}

func (u *userRow) present(roles []RoleView) *User {
	return &User{ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, MustChangePassword: u.MustChangePassword,
		Disabled: u.DisabledAt.Valid, Roles: nonNil(roles)}
}

func nonNil(roles []RoleView) []RoleView {
	if roles == nil {
		return []RoleView{}
	}
	return roles
}

// isUUID db-errors.ts dagi isUuid: versiya va variant tekshirilmaydi (zod uuid’dan yumshoq), katta-kichik harf farqsiz.
func isUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := range len(s) {
		c := s[i]
		switch {
		case i == 8 || i == 13 || i == 18 || i == 23:
			if c != '-' {
				return false
			}
		case !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'):
			return false
		}
	}
	return true
}

func isUniqueViolation(err error) bool {
	var pqErr *pq.Error
	return errors.As(err, &pqErr) && pqErr.Code == "23505"
}

// sitesOf har tegishli bino uchun bittadan audit yozuvi: rolsiz foydalanuvchi uchun saytsiz bitta yozuv.
func sitesOf(siteIDs []*string) []*string {
	var out []*string
	for _, id := range siteIDs {
		if !slices.ContainsFunc(out, func(o *string) bool { return o == nil && id == nil || o != nil && id != nil && *o == *id }) {
			out = append(out, id)
		}
	}
	if len(out) == 0 {
		return []*string{nil}
	}
	return out
}

func (s *Users) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

func (s *Users) deny(ctx context.Context, a *access.Actor, corr, action string, on audit.Target) error {
	return access.Deny(ctx, s.DB, a, corr, action, on, nil)
}

// List GET /users. siteID nil — butun tashkilot. Yaroqsiz UUID mavjudlikni oshkor qilmaslik uchun rad etiladi.
func (s *Users) List(ctx context.Context, a *access.Actor, corr string, siteID *string) ([]User, error) {
	if siteID != nil && !isUUID(*siteID) {
		return nil, s.deny(ctx, a, corr, "user.read", audit.Target{TargetType: "site", TargetID: *siteID})
	}
	on := audit.Target{TargetType: "site", TargetID: "*"}
	if siteID != nil {
		on.TargetID = *siteID
	}
	if err := access.Require(ctx, s.DB, a, corr, "user.read", access.Target{OrganizationID: a.OrganizationID, SiteID: siteID}, on); err != nil {
		return nil, err
	}
	query, args := `SELECT id, user_id, role, site_id FROM role_assignments WHERE organization_id = $1`, []any{a.OrganizationID}
	if siteID != nil {
		query, args = query+` AND site_id = $2`, append(args, *siteID)
	}
	rows, err := s.DB.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byUser := map[string][]RoleView{}
	var userIDs []string
	for rows.Next() {
		var userID string
		var r RoleView
		if err := rows.Scan(&r.ID, &userID, &r.Role, &r.SiteID); err != nil {
			return nil, err
		}
		byUser[userID] = append(byUser[userID], r)
		if !slices.Contains(userIDs, userID) {
			userIDs = append(userIDs, userID)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := []User{}
	if siteID != nil && len(userIDs) == 0 {
		return out, nil
	}
	query, args = `SELECT `+userColumns+` FROM users WHERE organization_id = $1`, []any{a.OrganizationID}
	if siteID != nil {
		query, args = query+` AND id = ANY($2::uuid[])`, append(args, pq.Array(userIDs))
	}
	urows, err := s.DB.QueryContext(ctx, query+` ORDER BY username ASC`, args...)
	if err != nil {
		return nil, err
	}
	defer urows.Close()
	for urows.Next() {
		u, err := scanUser(urows)
		if err != nil {
			return nil, err
		}
		out = append(out, *u.present(byUser[u.ID]))
	}
	return out, urows.Err()
}

// Create POST /users: bosh parol almashtirilishi shart, rol berish huquqi har rol uchun tekshiriladi.
func (s *Users) Create(ctx context.Context, a *access.Actor, corr string, in CreateUser) (*User, error) {
	if err := s.requireRoles(ctx, a, corr, in.Roles, in.Username); err != nil {
		return nil, err
	}
	hash, err := HashPassword(in.Password)
	if err != nil {
		return nil, err
	}
	var out *User
	err = s.tx(ctx, func(tx *sql.Tx) error {
		// Foydalanuvchi nomi doim kichik harfda (usernameSchema faqat ASCII).
		row, err := scanUser(tx.QueryRowContext(ctx, `
			INSERT INTO users (organization_id, username, display_name, password_hash, must_change_password)
			VALUES ($1, lower($2), $3, $4, true) RETURNING `+userColumns, a.OrganizationID, in.Username, in.DisplayName, hash))
		if err != nil {
			return err
		}
		roles := make([]RoleView, 0, len(in.Roles))
		sites := make([]*string, 0, len(in.Roles))
		details := make([]map[string]any, 0, len(in.Roles))
		for _, r := range in.Roles {
			view, err := insertRole(ctx, tx, a.OrganizationID, row.ID, r)
			if err != nil {
				return err
			}
			roles, sites = append(roles, view), append(sites, r.SiteID)
			details = append(details, map[string]any{"role": r.Role, "siteId": r.SiteID})
		}
		out = row.present(roles)
		return s.ok(ctx, tx, a, corr, "user.create", row.ID, sitesOf(sites), map[string]any{"roles": details})
	})
	if isUniqueViolation(err) {
		return nil, &ConflictError{"Username or role already exists", "username_taken"}
	}
	return out, err
}

func insertRole(ctx context.Context, tx *sql.Tx, orgID, userID string, r RoleInput) (RoleView, error) {
	var v RoleView
	err := tx.QueryRowContext(ctx, `
		INSERT INTO role_assignments (organization_id, user_id, role, site_id) VALUES ($1, $2, $3, $4)
		RETURNING id, role, site_id`, orgID, userID, r.Role, r.SiteID).Scan(&v.ID, &v.Role, &v.SiteID)
	return v, err
}

// AddRole POST /users/:userId/roles.
func (s *Users) AddRole(ctx context.Context, a *access.Actor, corr, userID string, in RoleInput) (*RoleView, error) {
	user, err := s.user(ctx, a, corr, userID, "role.assign")
	if err != nil {
		return nil, err
	}
	if err := s.requireRoles(ctx, a, corr, []RoleInput{in}, user.ID); err != nil {
		return nil, err
	}
	var out RoleView
	err = s.tx(ctx, func(tx *sql.Tx) (err error) {
		if out, err = insertRole(ctx, tx, user.OrganizationID, user.ID, in); err != nil {
			return err
		}
		return s.ok(ctx, tx, a, corr, "role.assign", user.ID, []*string{in.SiteID}, map[string]any{"role": in.Role, "siteId": in.SiteID})
	})
	if isUniqueViolation(err) {
		return nil, &ConflictError{"Role already assigned", "role_exists"}
	}
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// RemoveRole DELETE /users/:userId/roles/:assignmentId.
func (s *Users) RemoveRole(ctx context.Context, a *access.Actor, corr, userID, assignmentID string) error {
	user, err := s.user(ctx, a, corr, userID, "role.remove")
	if err != nil {
		return err
	}
	on := audit.Target{TargetType: "role_assignment", TargetID: assignmentID}
	if !isUUID(assignmentID) {
		return s.deny(ctx, a, corr, "role.remove", on)
	}
	var id, role, orgID string
	var siteID *string
	err = s.DB.QueryRowContext(ctx, `SELECT id, role, organization_id, site_id FROM role_assignments WHERE id = $1 AND user_id = $2`,
		assignmentID, user.ID).Scan(&id, &role, &orgID, &siteID)
	if errors.Is(err, sql.ErrNoRows) {
		return s.deny(ctx, a, corr, "role.remove", on)
	}
	if err != nil {
		return err
	}
	target := access.Target{OrganizationID: orgID, SiteID: siteID, Role: &access.Assignment{Role: role, OrganizationID: orgID, SiteID: siteID}}
	if err := access.Require(ctx, s.DB, a, corr, "role.remove", target, audit.Target{TargetType: "role_assignment", TargetID: id}); err != nil {
		return err
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		// O‘chirilgan admin hisobga kirmaydi: uning rolini olib tashlash oxirgi faol adminni kamaytirmaydi.
		if role == access.RoleSchoolAdmin && siteID == nil && !user.DisabledAt.Valid {
			if n, err := orgAdminCount(ctx, tx, orgID); err != nil {
				return err
			} else if n <= 1 {
				return &ConflictError{"Cannot remove the last organization admin", "last_org_admin"}
			}
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM role_assignments WHERE id = $1", id); err != nil {
			return err
		}
		if err := RevokeSessions(ctx, tx, user.ID, ""); err != nil {
			return err
		}
		return s.ok(ctx, tx, a, corr, "role.remove", user.ID, []*string{siteID}, map[string]any{"role": role, "siteId": siteID})
	})
}

// ResetPassword POST /users/:userId/password-reset: o‘chirilgan hisobni yoqmaydi (CLI’dan farqli).
func (s *Users) ResetPassword(ctx context.Context, a *access.Actor, corr, userID string) (string, error) {
	user, roles, err := s.wholeUser(ctx, a, corr, userID)
	if err != nil {
		return "", err
	}
	if user.ID == a.UserID {
		return "", &ConflictError{"Change your own password instead", "self_action"}
	}
	password := OneTimePassword()
	hash, err := HashPassword(password)
	if err != nil {
		return "", err
	}
	err = s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			UPDATE users SET password_hash = $2, must_change_password = true, failed_login_count = 0, locked_until = NULL WHERE id = $1`,
			user.ID, hash); err != nil {
			return err
		}
		if err := RevokeSessions(ctx, tx, user.ID, ""); err != nil {
			return err
		}
		return s.ok(ctx, tx, a, corr, "auth.password_reset", user.ID, roleSites(roles), map[string]any{"via": "panel"})
	})
	return password, err
}

// SetDisabled PATCH /users/:userId.
func (s *Users) SetDisabled(ctx context.Context, a *access.Actor, corr, userID string, disabled bool) (*User, error) {
	user, roles, err := s.wholeUser(ctx, a, corr, userID)
	if err != nil {
		return nil, err
	}
	if disabled && user.ID == a.UserID {
		return nil, &ConflictError{"Cannot disable yourself", "self_action"}
	}
	isOrgAdmin := slices.ContainsFunc(roles, func(r RoleView) bool { return r.Role == access.RoleSchoolAdmin && r.SiteID == nil })
	var out *User
	err = s.tx(ctx, func(tx *sql.Tx) error {
		// Faol org adminlar qulflanib sanaladi: ikki admin bir-birini bir vaqtda o‘chira olmaydi.
		if disabled && isOrgAdmin && !user.DisabledAt.Valid {
			if n, err := orgAdminCount(ctx, tx, user.OrganizationID); err != nil {
				return err
			} else if n <= 1 {
				return &ConflictError{"Cannot disable the last organization admin", "last_org_admin"}
			}
		}
		var at any
		if disabled {
			at = s.now()
		}
		row, err := scanUser(tx.QueryRowContext(ctx, `UPDATE users SET disabled_at = $2 WHERE id = $1 RETURNING `+userColumns, user.ID, at))
		if err != nil {
			return err
		}
		if disabled {
			if err := RevokeSessions(ctx, tx, user.ID, ""); err != nil {
				return err
			}
		}
		action := "user.enable"
		if disabled {
			action = "user.disable"
		}
		out = row.present(roles)
		return s.ok(ctx, tx, a, corr, action, user.ID, roleSites(roles), nil)
	})
	return out, err
}

func roleSites(roles []RoleView) []*string {
	ids := make([]*string, len(roles))
	for i, r := range roles {
		ids[i] = r.SiteID
	}
	return sitesOf(ids)
}

// wholeUser: foydalanuvchining hamma rolini olib tashlay oladigan aktor uni boshqara oladi (o‘chirish, parol).
func (s *Users) wholeUser(ctx context.Context, a *access.Actor, corr, userID string) (*userRow, []RoleView, error) {
	user, err := s.user(ctx, a, corr, userID, "role.remove")
	if err != nil {
		return nil, nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, role, site_id, organization_id FROM role_assignments WHERE user_id = $1`, user.ID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var roles []RoleView
	var targets []struct {
		action string
		target access.Target
	}
	for rows.Next() {
		var r RoleView
		var orgID string
		if err := rows.Scan(&r.ID, &r.Role, &r.SiteID, &orgID); err != nil {
			return nil, nil, err
		}
		roles = append(roles, r)
		targets = append(targets, struct {
			action string
			target access.Target
		}{"role.remove", access.Target{OrganizationID: orgID, SiteID: r.SiteID, Role: &access.Assignment{Role: r.Role, OrganizationID: orgID, SiteID: r.SiteID}}})
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	if len(targets) == 0 {
		targets = append(targets, struct {
			action string
			target access.Target
		}{"user.read", access.Target{OrganizationID: user.OrganizationID}})
	}
	for _, t := range targets {
		if !access.Authorize(*a, t.action, t.target) {
			return nil, nil, s.deny(ctx, a, corr, "role.remove", audit.Target{TargetType: "user", TargetID: user.ID})
		}
	}
	return user, roles, nil
}

// requireRoles har rol uchun role.assign huquqini tekshiradi; begona yoki yo‘q sayt rad etiladi.
func (s *Users) requireRoles(ctx context.Context, a *access.Actor, corr string, roles []RoleInput, targetID string) error {
	var siteIDs []string
	for _, r := range roles {
		if r.SiteID != nil && !slices.Contains(siteIDs, *r.SiteID) {
			siteIDs = append(siteIDs, *r.SiteID)
		}
	}
	known := 0
	if len(siteIDs) > 0 {
		if err := s.DB.QueryRowContext(ctx, `SELECT count(*) FROM sites WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
			a.OrganizationID, pq.Array(siteIDs)).Scan(&known); err != nil {
			return err
		}
	}
	on := audit.Target{TargetType: "user", TargetID: targetID}
	if known != len(siteIDs) {
		return s.deny(ctx, a, corr, "role.assign", on)
	}
	for _, r := range roles {
		role := &access.Assignment{Role: r.Role, OrganizationID: a.OrganizationID, SiteID: r.SiteID}
		if err := access.Require(ctx, s.DB, a, corr, "role.assign", access.Target{OrganizationID: a.OrganizationID, SiteID: r.SiteID, Role: role}, on); err != nil {
			return err
		}
	}
	return nil
}

// user aktor tashkilotidagi foydalanuvchi; topilmasa yoki UUID bo‘lmasa begona obyekt kabi rad etiladi.
func (s *Users) user(ctx context.Context, a *access.Actor, corr, userID, action string) (*userRow, error) {
	if isUUID(userID) {
		row, err := scanUser(s.DB.QueryRowContext(ctx, `SELECT `+userColumns+` FROM users WHERE id = $1 AND organization_id = $2`, userID, a.OrganizationID))
		if err == nil {
			return row, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}
	return nil, s.deny(ctx, a, corr, action, audit.Target{TargetType: "user", TargetID: userID})
}

func orgAdminCount(ctx context.Context, tx *sql.Tx, orgID string) (int, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT ra.id FROM role_assignments ra JOIN users u ON u.id = ra.user_id
		WHERE ra.organization_id = $1 AND ra.role = 'school_admin' AND ra.site_id IS NULL AND u.disabled_at IS NULL
		FOR UPDATE`, orgID)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		n++
	}
	return n, rows.Err()
}

func (s *Users) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// ok har tegishli bino uchun bittadan yozuv: bino admini o‘z jurnalida ko‘radi (bitta correlationId).
func (s *Users) ok(ctx context.Context, tx *sql.Tx, a *access.Actor, corr, action, userID string, siteIDs []*string, details map[string]any) error {
	for _, siteID := range siteIDs {
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &a.OrganizationID, SiteID: siteID, ActorUserID: &a.UserID, Action: action,
			TargetType: "user", TargetID: userID, Result: "succeeded", Details: details}, corr); err != nil {
			return err
		}
	}
	return nil
}
