package identity

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/session"
)

const (
	lockThreshold = 10
	lockDuration  = 15 * time.Minute
)

// Auth auth.service.ts: login, logout va parol almashtirish. Now nil bo‘lsa soat vaqti.
type Auth struct {
	DB       *sql.DB
	Throttle *Throttle
	// Browsers tanish brauzerning o‘z cheklovi: hisob qulfi unga tegmaydi, shuning uchun parolni cheksiz sinay olmasligi kerak.
	Browsers *Throttle
	Now      func() time.Time
}

// NewAuth ikkala cheklov bilan: manzil bo‘yicha va tanish brauzer bo‘yicha (auth.service.ts konstruktori).
func NewAuth(db *sql.DB, now func() time.Time) *Auth {
	return &Auth{DB: db, Throttle: NewThrottle(now), Browsers: NewThrottleOf(now, lockThreshold, lockDuration), Now: now}
}

func (a *Auth) isKnown(browser string, user *credentialRow) bool {
	mark := knownMark(browser, user.PasswordHash)
	return mark != "" && a.Browsers.Hit(mark)
}

// credentialRow users qatori: tekshiruv uchun kerak ustunlar.
type credentialRow struct {
	ID, OrganizationID, Username, DisplayName, PasswordHash string
	MustChangePassword                                      bool
	LockedUntil, DisabledAt                                 sql.NullTime
}

func (u *credentialRow) summary() session.UserSummary {
	return session.UserSummary{ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, MustChangePassword: u.MustChangePassword}
}

// now JS Date kabi millisekundgacha: lockedUntil va sessiya vaqtlari bilan Nest’dagi kabi solishtiriladi.
func (a *Auth) now() time.Time {
	if a.Now != nil {
		return a.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

const credentialColumns = `id, organization_id, username, display_name, password_hash, must_change_password, locked_until, disabled_at`

func scanCredential(row *sql.Row) (*credentialRow, error) {
	var u credentialRow
	err := row.Scan(&u.ID, &u.OrganizationID, &u.Username, &u.DisplayName, &u.PasswordHash, &u.MustChangePassword, &u.LockedUntil, &u.DisabledAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &u, err
}

// Login Nest AuthService.login: javobning Set-Cookie qatorlari (sessiya birinchi), foydalanuvchi qisqacha ko‘rinishi yoki
// httpx.RateLimited / httpx.Unauthenticated (APIError).
func (a *Auth) Login(ctx context.Context, username, password, browser, ip, correlationID string) ([]string, *session.UserSummary, error) {
	// JS toLowerCase U+0130 ni "i̇" (ikki belgi) qiladi, Go esa "i": ASCII foydalanuvchi nomiga tasodifan moslashmasin.
	lowered := strings.ToLower(strings.ReplaceAll(username, "İ", "i̇"))
	user, err := scanCredential(a.DB.QueryRowContext(ctx, `SELECT `+credentialColumns+` FROM users WHERE lower(username) = $1`, lowered))
	if err != nil {
		return nil, nil, err
	}
	// Begona odam xato parollar bilan hisobni ham, umumiy manzilni ham (Docker orqasida hamma bitta) to‘sib qo‘yishi mumkin:
	// shu hisobga avval kirgan brauzerga ikkalasi ham tegmaydi.
	known := user != nil && a.isKnown(browser, user)
	if !known && !a.Throttle.Hit(ip) {
		return nil, nil, httpx.RateLimited
	}
	now := a.now()
	if user == nil || user.DisabledAt.Valid {
		BurnPassword(password)
		reason := "bad_credentials"
		if user != nil {
			reason = "disabled"
		}
		return nil, nil, a.reject(ctx, a.DB, "auth.login", user, reason, correlationID)
	}
	if err := a.verify(ctx, "auth.login", user, password, known, now, correlationID); err != nil {
		return nil, nil, err
	}
	var token string
	cleared, err := a.inTx(ctx, func(tx *sql.Tx) (bool, error) {
		// scrypt davomida boshqa urinish hisobni qulflagan bo‘lsa, muvaffaqiyat qulfni yecha olmaydi.
		ok, err := clearFailures(ctx, tx, user.ID, known, now)
		if !ok || err != nil {
			return false, err
		}
		if token, err = CreateSession(ctx, tx, user.ID, now); err != nil {
			return false, err
		}
		return true, a.succeeded(ctx, tx, "auth.login", user, correlationID)
	})
	if err != nil {
		return nil, nil, err
	}
	if !cleared {
		return nil, nil, a.reject(ctx, a.DB, "auth.login", user, "locked", correlationID)
	}
	summary := user.summary()
	return []string{SessionCookie(token), browserCookie(browser, user.PasswordHash, user.PasswordHash)}, &summary, nil
}

// Logout sessiyani o‘chiradi va auth.logout yozadi.
func (a *Auth) Logout(ctx context.Context, userID, organizationID, sessionID, correlationID string) error {
	_, err := a.inTx(ctx, func(tx *sql.Tx) (bool, error) {
		if err := deleteSession(ctx, tx, sessionID); err != nil {
			return false, err
		}
		return true, audit.Write(ctx, tx, audit.Entry{OrganizationID: &organizationID, ActorUserID: &userID, Action: "auth.logout",
			TargetType: "session", TargetID: sessionID, Result: "succeeded"}, correlationID)
	})
	return err
}

func deleteSession(ctx context.Context, tx *sql.Tx, id string) error {
	_, err := tx.ExecContext(ctx, "DELETE FROM auth_sessions WHERE id = $1", id)
	return err
}

// ChangePassword joriy parolni login bilan bir xil qulf hisoblagichidan o‘tkazadi: ochiq sessiyadan parolni taxmin qilib bo‘lmaydi.
// Eski parol bilan berilgan brauzer belgisi o‘ladi, shuning uchun yangisini (Set-Cookie qatori) qaytaradi.
func (a *Auth) ChangePassword(ctx context.Context, userID, sessionID, current, next, browser, correlationID string) (string, error) {
	user, err := scanCredential(a.DB.QueryRowContext(ctx, `SELECT `+credentialColumns+` FROM users WHERE id = $1`, userID))
	if err != nil {
		return "", err
	}
	if user == nil {
		return "", httpx.Unauthenticated
	}
	now := a.now()
	known := a.isKnown(browser, user)
	if err := a.verify(ctx, "auth.password_changed", user, current, known, now, correlationID); err != nil {
		return "", err
	}
	hash, err := HashPassword(next)
	if err != nil {
		return "", err
	}
	changed, err := a.inTx(ctx, func(tx *sql.Tx) (bool, error) {
		ok, err := clearFailures(ctx, tx, user.ID, known, now)
		if !ok || err != nil {
			return false, err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1", user.ID, hash); err != nil {
			return false, err
		}
		if err := RevokeSessions(ctx, tx, user.ID, sessionID); err != nil {
			return false, err
		}
		return true, a.succeeded(ctx, tx, "auth.password_changed", user, correlationID)
	})
	if err != nil {
		return "", err
	}
	if !changed {
		return "", a.reject(ctx, a.DB, "auth.password_changed", user, "locked", correlationID)
	}
	return browserCookie(browser, user.PasswordHash, hash), nil
}

// inTx fn false qaytarsa ham tranzaksiyani commit qiladi (Nest `return null` kabi): fn yozmagan bo‘lishi shart.
func (a *Auth) inTx(ctx context.Context, fn func(*sql.Tx) (bool, error)) (bool, error) {
	tx, err := a.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	ok, err := fn(tx)
	if err != nil {
		return false, err
	}
	return ok, tx.Commit()
}

// verify qulf va parolni tekshiradi; xato bo‘lsa hisoblaydi, audit qiladi va httpx.Unauthenticated qaytaradi.
func (a *Auth) verify(ctx context.Context, check string, user *credentialRow, password string, known bool, now time.Time, correlationID string) error {
	if !known && user.LockedUntil.Valid && user.LockedUntil.Time.Truncate(time.Millisecond).After(now) {
		BurnPassword(password)
		return a.reject(ctx, a.DB, check, user, "locked", correlationID)
	}
	if VerifyPassword(password, user.PasswordHash) {
		return nil
	}
	_, err := a.inTx(ctx, func(tx *sql.Tx) (bool, error) {
		lockedNow, err := countFailure(ctx, tx, user.ID, now)
		if err != nil {
			return false, err
		}
		if err := a.failed(ctx, tx, check, user, "bad_credentials", correlationID); err != nil {
			return false, err
		}
		if lockedNow {
			err = audit.Write(ctx, tx, audit.Entry{OrganizationID: &user.OrganizationID, Action: "auth.lockout",
				TargetType: "user", TargetID: user.ID, Result: "succeeded"}, correlationID)
		}
		return true, err
	})
	if err != nil {
		return err
	}
	return httpx.Unauthenticated
}

// countFailure atomik hisoblagich: qulf aniq 10-xatoda bir marta qo‘yiladi; eskirgan qulf yangi hisob boshlaydi.
func countFailure(ctx context.Context, tx *sql.Tx, userID string, now time.Time) (bool, error) {
	var count int
	var lockedUntil sql.NullTime
	err := tx.QueryRowContext(ctx, `
		UPDATE users SET
			failed_login_count = CASE WHEN locked_until IS NOT NULL AND locked_until <= $2::timestamptz THEN 1 ELSE failed_login_count + 1 END,
			locked_until = CASE WHEN locked_until IS NOT NULL AND locked_until <= $2::timestamptz THEN NULL
				WHEN failed_login_count + 1 = $4 THEN $3::timestamptz ELSE locked_until END
		WHERE id = $1 RETURNING failed_login_count, locked_until`,
		userID, now, now.Add(lockDuration), lockThreshold).Scan(&count, &lockedUntil)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return count == lockThreshold && lockedUntil.Valid, err
}

// clearFailures faqat qulf yo‘q (yoki muddati o‘tgan, yoki brauzer tanish) va hisob faol bo‘lsa hisoblagichni nolga tushiradi; aks holda false.
func clearFailures(ctx context.Context, tx *sql.Tx, userID string, known bool, now time.Time) (bool, error) {
	res, err := tx.ExecContext(ctx, `
		UPDATE users SET failed_login_count = 0, locked_until = NULL
		WHERE id = $1 AND disabled_at IS NULL AND ($3 OR locked_until IS NULL OR locked_until <= $2::timestamptz)`, userID, now, known)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

func (a *Auth) reject(ctx context.Context, q audit.Execer, check string, user *credentialRow, reason, correlationID string) error {
	if err := a.failed(ctx, q, check, user, reason, correlationID); err != nil {
		return err
	}
	return httpx.Unauthenticated
}

func (a *Auth) succeeded(ctx context.Context, tx audit.Execer, check string, user *credentialRow, correlationID string) error {
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &user.OrganizationID, ActorUserID: &user.ID, Action: check,
		TargetType: "user", TargetID: user.ID, Result: "succeeded"}, correlationID)
}

// failed login’da aktor yo‘q (hali kirmagan), parol almashtirishda aktor — foydalanuvchining o‘zi.
func (a *Auth) failed(ctx context.Context, q audit.Execer, check string, user *credentialRow, reason, correlationID string) error {
	e := audit.Entry{Action: check, Result: "failed", Details: map[string]any{"reason": reason}}
	if user != nil {
		e.OrganizationID, e.TargetType, e.TargetID = &user.OrganizationID, "user", user.ID
		if check != "auth.login" {
			e.ActorUserID = &user.ID
		}
	}
	return audit.Write(ctx, q, e, correlationID)
}
