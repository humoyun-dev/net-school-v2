package devices

import (
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// exam qurilmaga imtihon oynasi qo‘shadi (disabled nil — ochiq).
func exam(t *testing.T, c *testdb.Classroom, dev string, enabled time.Time, disabled *time.Time) {
	t.Helper()
	if _, err := c.DB.Exec(`INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, disabled_at, enabled_by) VALUES ($1, $2, $3, $4, $5, $6)`,
		dev, c.Org, c.Site, enabled, disabled, c.Admin); err != nil {
		t.Fatal(err)
	}
}

// TestHeartbeatExamLease: ochiq device_recordings oynasi bo‘lsa heartbeat top-level imtihon lease’ini beradi (darssiz),
// bo‘lmasa bermaydi; klient yozuvni qo‘llamasa yoki hubda yozuv o‘chiq bo‘lsa ham bermaydi.
func TestHeartbeatExamLease(t *testing.T) {
	c := testdb.NewClassroom(t)
	ctx := t.Context()
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	dev := c.Device(t, c.Room, &at)
	device := deviceauth.Device{ID: dev, OrganizationID: c.Org, SiteID: c.Site}
	p := &Presence{DB: c.DB, RecordingEnabled: true, Now: func() time.Time { return at }}

	// O‘chirilgan oyna kech bo‘laklar uchun qoladi, lekin yozuvni davom ettirmaydi.
	stopped := at.Add(-time.Hour)
	exam(t, c, dev, at.Add(-2*time.Hour), &stopped)
	hb, err := p.Heartbeat(ctx, device, true)
	if err != nil {
		t.Fatal(err)
	}
	if hb.RecordingLease != nil {
		t.Fatalf("yoqilmaganda lease: %+v", hb.RecordingLease)
	}

	exam(t, c, dev, at.Add(-time.Minute), nil)
	hb, err = p.Heartbeat(ctx, device, true)
	if err != nil {
		t.Fatal(err)
	}
	if hb.RecordingLease == nil || hb.RecordingLease.SegmentSeconds != 10 || hb.RecordingLease.MaxWidth != 1920 || hb.RecordingLease.LeaseMs != 20_000 || hb.RecordingLease.StartedAt == nil {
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

// Yangilanish mijozni qayta ishga tushiradi: imtihon yozuvi yoqiq ekan helper ishorasi berilmaydi, boshqa dasturlar beriladi.
func TestLockStateHoldsUpdateDuringExam(t *testing.T) {
	c := testdb.NewClassroom(t)
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	dev := c.Device(t, c.Room, &at)
	device := deviceauth.Device{ID: dev, OrganizationID: c.Org, SiteID: c.Site}
	p := &Presence{DB: c.DB, Now: func() time.Time { return at }}
	action := func(kind string, created time.Time) (id string) {
		if err := c.DB.QueryRow(`WITH p AS (INSERT INTO software_packages (organization_id, name, version, file_name, size, sha256, created_by, created_at)
				VALUES ($1, $2, '1', 'p', 1, $2, $3, $4) RETURNING id),
			a AS (INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
				SELECT $1, id, $2, '{}', '[]', 1, 'running', $3, $4, $4 FROM p RETURNING id)
			INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, updated_at)
				SELECT id, $5, $1, $6, 0, 'pending', $4 FROM a RETURNING action_id`, c.Org, kind, c.Admin, created, dev, c.Site).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	offered := func() string {
		t.Helper()
		state, err := p.LockStateOf(t.Context(), device)
		if err != nil {
			t.Fatal(err)
		}
		if state.SoftwareAction == nil {
			return ""
		}
		return *state.SoftwareAction
	}
	update := action("update", at)
	stopped := at.Add(-time.Hour)
	exam(t, c, dev, at.Add(-2*time.Hour), &stopped)
	if got := offered(); got != update {
		t.Fatalf("yopiq oyna to‘smaydi: %q", got)
	}
	exam(t, c, dev, at, nil)
	if got := offered(); got != "" {
		t.Fatalf("imtihonda berildi: %q", got)
	}
	install := action("install", at.Add(time.Second))
	if got := offered(); got != install {
		t.Fatalf("oddiy dastur to‘silmaydi: %q", got)
	}
}
