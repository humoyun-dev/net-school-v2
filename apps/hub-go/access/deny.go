package access

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
)

var (
	// ErrDenied handler 403 scope_denied qaytaradi; rad etish audit’ga allaqachon yozilgan.
	ErrDenied = errors.New("access: scope_denied")
	// ErrUnauthenticated aktor yo‘q (sessiyasiz yo‘l); handler 401 unauthenticated qaytaradi.
	ErrUnauthenticated = errors.New("access: unauthenticated")
)

// Require ruxsatni tekshiradi; rad etilsa denied audit’ni alohida tranzaksiyada commit qilib ErrDenied qaytaradi.
// Audit yozilmasa shu xato qaytadi (handler 500), ruxsatsizlik niqobi ostida yutilmaydi.
func Require(ctx context.Context, db *sql.DB, a *Actor, correlationID, action string, t Target, on audit.Target) error {
	if a == nil {
		return ErrUnauthenticated
	}
	if Authorize(*a, action, t) {
		return nil
	}
	return Deny(ctx, db, a, correlationID, action, on, t.SiteID)
}

// Deny topilmagan yoki begona obyektni ham ruxsatsizlik kabi ko‘rsatadi (mavjudligi oshkor bo‘lmasin).
func Deny(ctx context.Context, db *sql.DB, a *Actor, correlationID, action string, on audit.Target, siteID *string) error {
	if a == nil {
		return ErrUnauthenticated
	}
	// Mijoz uzilsa ham rad etish izi qolishi kerak.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	entry := audit.Entry{OrganizationID: &a.OrganizationID, SiteID: siteID, ActorUserID: &a.UserID, Action: action,
		TargetType: on.TargetType, TargetID: on.TargetID, Result: "denied"}
	if err := audit.Write(ctx, tx, entry, correlationID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return ErrDenied
}
