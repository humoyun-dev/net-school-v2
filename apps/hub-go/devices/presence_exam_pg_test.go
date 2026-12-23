package devices

import (
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// TestHeartbeatExamLease: device_recordings qatori bo‘lsa heartbeat top-level imtihon lease’ini beradi (darssiz),
// bo‘lmasa bermaydi; klient yozuvni qo‘llamasa yoki hubda yozuv o‘chiq bo‘lsa ham bermaydi.
func TestHeartbeatExamLease(t *testing.T) {
	c := testdb.NewClassroom(t)
	ctx := t.Context()
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	dev := c.Device(t, c.Room, &at)
	device := deviceauth.Device{ID: dev, OrganizationID: c.Org, SiteID: c.Site}
	p := &Presence{DB: c.DB, RecordingEnabled: true, Now: func() time.Time { return at }}

	hb, err := p.Heartbeat(ctx, device, true)
	if err != nil {
		t.Fatal(err)
	}
	if hb.RecordingLease != nil {
		t.Fatalf("yoqilmaganda lease: %+v", hb.RecordingLease)
	}

	if _, err := c.DB.Exec(`INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, $4, $5)`,
		dev, c.Org, c.Site, at.Add(-time.Hour), c.Admin); err != nil {
		t.Fatal(err)
	}
	hb, err = p.Heartbeat(ctx, device, true)
	if err != nil {
		t.Fatal(err)
	}
	if hb.RecordingLease == nil || hb.RecordingLease.SegmentSeconds != 60 || hb.RecordingLease.MaxWidth != 1920 || hb.RecordingLease.LeaseMs != 20_000 {
		t.Fatalf("imtihon lease: %+v", hb.RecordingLease)
	}
	if hb.Lesson != nil {
		t.Fatalf("dars kutilmagan: %+v", hb.Lesson)
	}

	// Indikatorsiz klient (visibleRecorder=false): lease yo‘q.
	if hb, err = p.Heartbeat(ctx, device, false); err != nil || hb.RecordingLease != nil {
		t.Fatalf("bayroqsiz lease: %+v %v", hb.RecordingLease, err)
	}
	// Hubda yozuv o‘chiq: lease yo‘q.
	off := &Presence{DB: c.DB, RecordingEnabled: false, Now: func() time.Time { return at }}
	if hb, err = off.Heartbeat(ctx, device, true); err != nil || hb.RecordingLease != nil {
		t.Fatalf("o‘chiq hubda lease: %+v %v", hb.RecordingLease, err)
	}
}
