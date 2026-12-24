package devices

import (
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// Chiqarilgan kompyuterning ochiq imtihon oynasi yopiladi (qatorlar qoladi); boshqa kompyuterniki va eski oynaga tegilmaydi.
func TestRetireClosesExamWindow(t *testing.T) {
	c := testdb.NewClassroom(t)
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	dev, other := c.Device(t, c.Room, &at), c.Device(t, c.Room, &at)
	stopped := at.Add(-time.Hour)
	exam(t, c, dev, at.Add(-2*time.Hour), &stopped)
	exam(t, c, dev, at.Add(-time.Minute), nil)
	exam(t, c, other, at.Add(-time.Minute), nil)
	admin := &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: c.Org}}}
	if err := (&Admin{DB: c.DB, Now: func() time.Time { return at }}).Retire(t.Context(), admin, "corr", dev); err != nil {
		t.Fatal(err)
	}
	var old, closed, open int
	if err := c.DB.QueryRow(`SELECT count(*) FILTER (WHERE device_id = $1 AND disabled_at = $3), count(*) FILTER (WHERE device_id = $1 AND disabled_at = $4),
			count(*) FILTER (WHERE device_id = $2 AND disabled_at IS NULL) FROM device_recordings`, dev, other, stopped, at).Scan(&old, &closed, &open); err != nil {
		t.Fatal(err)
	}
	if old != 1 || closed != 1 || open != 1 {
		t.Fatalf("eski %d, yopilgan %d, boshqa ochiq %d", old, closed, open)
	}
}
