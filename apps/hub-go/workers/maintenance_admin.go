package workers

import (
	"context"
	"database/sql"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/accounts"
	"github.com/humoyun-dev/net-school/apps/hub-go/campus"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
)

// expireAccountTargets accounts paketida.
func (m *Maintenance) expireAccountTargets(ctx context.Context, now time.Time) (count int, err error) {
	corr := correlation()
	err = m.tx(ctx, func(tx *sql.Tx) (err error) {
		count, err = accounts.ExpireDue(ctx, tx, now, corr)
		return
	})
	return
}

// expireSuspensions suspension.service.ts `expireDue`: tugagan (bekor qilinmagan) istisnolar uchun audit bir marta (policy paketida).
func (m *Maintenance) expireSuspensions(ctx context.Context, now time.Time) error {
	corr := correlation()
	return m.tx(ctx, func(tx *sql.Tx) error { return policy.ExpireSuspensions(ctx, tx, now, corr) })
}

// expireCampusActions muddati o‘tgan markaz amallari (campus paketida).
func (m *Maintenance) expireCampusActions(ctx context.Context, now time.Time) error {
	return m.tx(ctx, func(tx *sql.Tx) error { return campus.ExpireDue(ctx, tx, now, correlation()) })
}

// advanceRollouts software paketida.
func (m *Maintenance) advanceRollouts(ctx context.Context, now time.Time) error {
	return software.AdvanceAll(ctx, m.DB, now)
}
