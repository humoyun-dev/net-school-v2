package workers

import (
	"context"
	"database/sql"
	"time"
)

// CampusInterval campus-sync.worker.ts INTERVAL_MS.
const CampusInterval = time.Minute

// Campus kampus → markaz sinxronlashini "campus" qulfi ostida yuritadi (bir nechta nusxada ham bitta); ctx tugaguncha
// qaytmaydi. every nol — CampusInterval.
func Campus(ctx context.Context, db *sql.DB, every time.Duration, tick func(context.Context) (string, error)) {
	Run(ctx, db, "campus", cmpOr(every, CampusInterval), func(ctx context.Context) error {
		_, err := tick(ctx)
		return err
	})
}
