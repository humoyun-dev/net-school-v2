package power

import (
	"testing"
	"time"

	"github.com/lib/pq"
)

// Keyingi vaqti hisoblanmaydigan jadvallar (qo‘lda buzilgan mintaqa) navbatni egallab, boshqalarni to‘smasligi kerak.
func TestUncomputableScheduleDoesNotStarveOthers(t *testing.T) {
	f := newAccess(t)
	now := time.Date(2027, 1, 4, 12, 0, 0, 0, time.UTC)
	add := func(zone string, due time.Time) (id string) {
		t.Helper()
		if err := f.DB.QueryRow(`INSERT INTO power_schedules (organization_id, type, scope, site_ids, days_of_week, time_of_day, timezone,
				enabled, next_run_at, created_by, created_at, updated_at)
			VALUES ($1, 'shutdown', $2::jsonb, $3, '{1}', '19:00', $4, true, $5, $6, $7, $7) RETURNING id`,
			f.Org, `{"kind":"sites","siteIds":["`+f.Site+`"]}`, pq.Array([]string{f.Site}), zone, due, f.Admin, now).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	for range duePerTick {
		add("Mars/Base", now.Add(-time.Hour))
	}
	good := add("PST", now.Add(-time.Minute))
	for range 2 {
		if err := RunDueSchedules(t.Context(), f.DB, now); err != nil {
			t.Fatal(err)
		}
	}
	// Buzuqlari amal yaratmaydi (NestJS kabi) va navbatdan chiqadi.
	if n := f.count(`power_schedules WHERE timezone = 'Mars/Base' AND next_run_at IS NULL AND enabled`); n != duePerTick {
		t.Errorf("to‘xtagan jadvallar: %d", n)
	}
	if n := f.count(`power_actions`); n != 1 {
		t.Errorf("amallar: %d, faqat sog‘lom jadvalniki kutilgan", n)
	}
	var next time.Time
	if err := f.DB.QueryRow(`SELECT next_run_at FROM power_schedules WHERE id = $1`, good).Scan(&next); err != nil {
		t.Fatal(err)
	}
	if !next.After(now) || f.count(`power_actions WHERE status <> 'missed' AND schedule_id = '`+good+`'`) != 1 {
		t.Errorf("sog‘lom jadval ishlamadi: %v", next)
	}
}
