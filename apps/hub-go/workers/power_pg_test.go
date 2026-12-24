package workers

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

// pfixture power-worker.test.ts muhiti: ikki bino (domenlari: bo‘sh va dom-b), soxta MeshCentral, qo‘lda suriladigan soat.
type pfixture struct {
	mfixture
	mesh      *meshcentral.Fake
	connected bool
	worker    *Power
	admin     *access.Actor
}

var t0 = time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)

func newPower(t *testing.T) *pfixture {
	c := testdb.NewClassroom(t)
	f := &pfixture{mfixture: mfixture{Classroom: c, t: t, at: t0, room: c.Room}, mesh: meshcentral.NewFake(), connected: true}
	f.exec(`UPDATE sites SET mesh_domain_id = CASE WHEN id = $1 THEN '' ELSE 'dom-b' END`, c.Site)
	f.worker = f.newWorker()
	f.admin = &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: c.Org}}}
	return f
}

func (f *pfixture) mshe() *remotesessions.Mesh {
	return &remotesessions.Mesh{Factory: f.mesh.Factory, InstanceID: "local"}
}

func (f *pfixture) newWorker() *Power {
	return &Power{DB: f.DB, Now: f.clock, Mesh: f.mshe(), Connected: func() bool { return f.connected }}
}

func (f *pfixture) service() *power.Service {
	return &power.Service{DB: f.DB, Now: f.clock, Mesh: f.mshe()}
}

type boundDevice struct{ device, node string }

func (f *pfixture) bound(online bool, site string) boundDevice {
	f.t.Helper()
	domain := ""
	if site != f.Site {
		domain = "dom-b"
	}
	d := f.Device(f.t, "", nil)
	f.exec(`UPDATE devices SET site_id = $2 WHERE id = $1`, d, site)
	node := "node-" + d[:8]
	f.mesh.SetNode(node, meshcentral.FakeNode{Domain: domain, Name: node, Online: online})
	f.exec(`INSERT INTO mesh_bindings (device_id, organization_id, site_id, mesh_instance_id, mesh_domain_id, mesh_node_id, bound_by)
		VALUES ($1, $2, $3, 'local', $4, $5, $6)`, d, f.Org, site, domain, node, f.Admin)
	return boundDevice{d, node}
}

func (f *pfixture) node(d boundDevice, online bool, os string) {
	n := meshcentral.FakeNode{Name: d.node, Online: online}
	if os == "-" {
		n.NoOS = true
	} else if os != "" {
		n.OS = &os
	}
	f.mesh.SetNode(d.node, n)
}

// act preview → tasdiq → yaratish (haqiqiy oqim), amal id’si.
func (f *pfixture) act(kind string, scope power.Scope, runAt *time.Time) string {
	f.t.Helper()
	in := power.Request{Type: kind, Scope: scope}
	if runAt != nil {
		s := runAt.Format("2006-01-02T15:04:05.000Z")
		in.RunAt = &s
	}
	s := f.service()
	preview, err := s.Preview(f.t.Context(), f.admin, "corr", in)
	if err != nil {
		f.t.Fatal(err)
	}
	in.Confirm, in.PreviewToken = &preview.DeviceCount, &preview.PreviewToken
	status, body, err := s.Create(f.t.Context(), f.admin, "corr", uuid.New(), in)
	if err != nil || status != 202 {
		f.t.Fatal(status, err)
	}
	var out struct{ ID string }
	if err := json.Unmarshal(body, &out); err != nil {
		f.t.Fatal(err)
	}
	return out.ID
}

func (f *pfixture) siteScope(site string) power.Scope {
	return power.Scope{Kind: "sites", IDs: []string{site}}
}
func (f *pfixture) org() power.Scope { return power.Scope{Kind: "organization"} }

func (f *pfixture) step(at time.Time) {
	f.t.Helper()
	f.at = at
	if err := f.worker.Tick(context.Background(), at); err != nil {
		f.t.Fatal(err)
	}
}

// target holat[/sabab] — bitta qurilmaniki.
func (f *pfixture) target(action string, d boundDevice) string {
	f.t.Helper()
	return f.one(`SELECT status || coalesce('/' || reason, '') FROM power_action_targets WHERE action_id = $1 AND device_id = $2`, action, d.device)
}

func (f *pfixture) status(action string) string {
	return f.one(`SELECT status FROM power_actions WHERE id = $1`, action)
}

func (f *pfixture) sent() int { return len(f.mesh.PowerRequests()) }

func sec(n int) time.Time { return t0.Add(time.Duration(n) * time.Second) }

func TestPowerWaves(t *testing.T) {
	f := newPower(t)
	for range 120 {
		f.bound(true, f.Site)
	}
	f.act("shutdown", f.siteScope(f.Site), nil)
	f.step(t0)
	eq(t, "1-to‘lqin", f.sent(), 50)
	f.step(sec(1))
	eq(t, "oraliq", f.sent(), 50)
	f.step(sec(5))
	eq(t, "2-to‘lqin", f.sent(), 100)
	f.step(sec(10))
	eq(t, "3-to‘lqin", f.sent(), 120)
	nodes := map[string]bool{}
	for _, r := range f.mesh.PowerRequests() {
		nodes[r.Upstream.NodeID] = true
	}
	eq(t, "har qurilmaga bir marta", len(nodes), 120)
}

func TestPowerOutcomes(t *testing.T) {
	f := newPower(t)
	d := f.bound(true, f.Site)
	id := f.act("shutdown", f.siteScope(f.Site), nil)
	f.step(t0)
	eq(t, "yuborildi", f.target(id, d), "sent")
	f.node(d, false, "")
	f.step(sec(5))
	eq(t, "o‘chdi", f.target(id, d), "succeeded")
	eq(t, "tugadi", f.status(id), "completed")
	eq(t, "audit", f.one(`SELECT coalesce(actor_user_id::text, 'null') || '/' || (details->>'succeeded') || '/' || (details->>'type')
		FROM audit_events WHERE action = 'power.completed' AND target_id = $1`, id), "null/1/shutdown")

	f.node(d, true, "")
	f.at = sec(10)
	reboot := f.act("reboot", f.siteScope(f.Site), nil)
	f.step(sec(10))
	f.step(sec(15))
	eq(t, "hali onlayn", f.target(reboot, d), "sent")
	f.node(d, false, "")
	f.step(sec(20))
	eq(t, "offline ko‘rildi", f.one(`SELECT status || '/' || (offline_seen_at IS NOT NULL)::text FROM power_action_targets WHERE action_id = $1`, reboot), "sent/true")
	f.node(d, true, "")
	f.step(sec(50))
	eq(t, "qaytdi", f.target(reboot, d), "succeeded")
}

func TestPowerForced(t *testing.T) {
	const windows = "Microsoft Windows 11 Pro - 23H2/22631"
	f := newPower(t)
	d := f.bound(true, f.Site)
	system, before := windows, float64(sec(-3600).UnixMilli())
	f.mesh.SetNode(d.node, meshcentral.FakeNode{Name: d.node, Online: true, OS: &system, ConnectedAt: &before})
	id := f.act("shutdown", f.siteScope(f.Site), nil)
	f.step(t0)
	f.step(sec(59))
	eq(t, "60 s dan oldin", len(f.mesh.ForcedRequests()), 0)
	f.step(sec(60))
	forced := f.mesh.ForcedRequests()
	eq(t, "majburiy", len(forced), 1)
	eq(t, "buyruq", forced[0].Type+"/"+forced[0].Platform+"/"+forced[0].Upstream.NodeID, "shutdown/windows/"+d.node)
	f.step(sec(61))
	f.step(sec(90))
	eq(t, "bir marta", len(f.mesh.ForcedRequests()), 1)
	f.node(d, false, windows)
	f.step(sec(95))
	eq(t, "natija", f.one(`SELECT status || '/' || (extract(epoch FROM forced_at - $2::timestamptz))::int FROM power_action_targets WHERE action_id = $1`, id, t0), "succeeded/60")
	eq(t, "audit", f.one(`SELECT (details->>'type') || '/' || (details->>'platform') || '/' || (details->>'deviceId') FROM audit_events
		WHERE action = 'power.forced' AND actor_user_id IS NULL`), "shutdown/windows/"+d.device)

	// Uyqu va OS’i noma’lum qurilma hech qachon majburlanmaydi.
	f.node(d, true, windows)
	f.at = sec(100)
	sleep := f.act("sleep", f.siteScope(f.Site), nil)
	f.step(sec(100))
	f.step(sec(170))
	f.node(d, true, "-")
	f.at = sec(1000)
	shutdown := f.act("shutdown", f.siteScope(f.Site), nil)
	f.step(sec(1000))
	f.step(sec(1070))
	eq(t, "majburlanmadi", f.count(`SELECT 1 FROM power_action_targets WHERE action_id IN ($1, $2) AND forced_at IS NOT NULL`, sleep, shutdown), 0)
	eq(t, "buyruq soni", len(f.mesh.ForcedRequests()), 1)
}

// Hub o‘chiq turganda kompyuter buyruqni bajarib qaytgan: oflayn holati ko‘rilmagan, ikkinchi marta uzilmaydi.
func TestPowerNotForcedAfterReconnect(t *testing.T) {
	for _, kind := range []string{"shutdown", "reboot"} {
		t.Run(kind, func(t *testing.T) {
			f := newPower(t)
			d := f.bound(true, f.Site)
			connected := func(at time.Time) {
				ms := float64(at.UnixMilli())
				f.mesh.SetNode(d.node, meshcentral.FakeNode{Name: d.node, Online: true, ConnectedAt: &ms})
			}
			connected(sec(-3600))
			id := f.act(kind, f.siteScope(f.Site), nil)
			f.step(t0)
			connected(sec(45))
			f.step(sec(90))
			eq(t, "majburlanmadi", len(f.mesh.ForcedRequests()), 0)
			eq(t, "kutilyapti", f.target(id, d), "sent")
			f.step(sec(600))
			eq(t, "natija", f.one(`SELECT status || '/' || (forced_at IS NULL)::text FROM power_action_targets WHERE action_id = $1`, id), "unknown/true")
		})
	}
}

// MeshCentral sekin: ro‘yxat tekshiruv boshlanganidan ancha keyin keldi, agent shu orada (buyruqdan oldin) ulangan.
func TestPowerForcedWhenConnectedDuringList(t *testing.T) {
	f := newPower(t)
	d := f.bound(true, f.Site)
	id := f.act("shutdown", f.siteScope(f.Site), nil)
	f.mesh.BeforeList = func() {
		f.mesh.BeforeList = nil
		connected := float64(sec(5).UnixMilli())
		f.mesh.SetNode(d.node, meshcentral.FakeNode{Name: d.node, Online: true, ConnectedAt: &connected})
		f.at = sec(10)
	}
	f.step(t0)
	eq(t, "sent_at", f.one(`SELECT (extract(epoch FROM sent_at - $2::timestamptz))::int FROM power_action_targets WHERE action_id = $1`, id, t0), "10")
	f.step(sec(69))
	eq(t, "60 s dan oldin", len(f.mesh.ForcedRequests()), 0)
	f.step(sec(70))
	eq(t, "majburiy", len(f.mesh.ForcedRequests()), 1)
}

func TestPowerForcedOnceEvenOnFailure(t *testing.T) {
	f := newPower(t)
	f.bound(true, f.Site)
	f.act("reboot", f.siteScope(f.Site), nil)
	f.step(t0)
	f.mesh.SetPowerFailing(true)
	f.step(sec(60))
	f.mesh.SetPowerFailing(false)
	f.step(sec(70))
	eq(t, "qayta yuborilmadi", len(f.mesh.ForcedRequests()), 0)
	eq(t, "forced_at qoldi", f.count(`SELECT 1 FROM power_action_targets WHERE forced_at IS NOT NULL`), 1)
}

func TestPowerUnknownOfflineAndWake(t *testing.T) {
	f := newPower(t)
	on := f.bound(true, f.Site)
	id := f.act("reboot", f.siteScope(f.Site), nil)
	f.step(t0)
	f.step(sec(599))
	eq(t, "muddatdan oldin", f.target(id, on), "sent")
	f.step(sec(600))
	eq(t, "muddat", f.target(id, on), "unknown")
	eq(t, "tugadi", f.status(id), "completed")

	off := f.bound(false, f.Site)
	f.at = sec(700)
	shutdown := f.act("shutdown", power.Scope{Kind: "devices", IDs: []string{off.device}}, nil)
	f.step(sec(700))
	eq(t, "o‘chiq", f.target(shutdown, off), "failed/device_offline")

	f.at = sec(800)
	before := f.sent()
	wake := f.act("wake", f.siteScope(f.Site), nil)
	f.step(sec(800))
	eq(t, "yoniq", f.target(wake, on), "succeeded")
	eq(t, "o‘chiqqa yuborildi", f.target(wake, off), "sent")
	eq(t, "bitta so‘rov", f.sent()-before, 1)

	f.mesh.SetWakeResult(off.node, meshcentral.PowerResult{Accepted: false, Reason: "wake_unsupported"})
	f.at = sec(900)
	rejected := f.act("wake", power.Scope{Kind: "devices", IDs: []string{off.device}}, nil)
	f.step(sec(900))
	eq(t, "MAC yo‘q", f.target(rejected, off), "failed/wake_unsupported")
}

// Rad etilgan wake boshqa amalning targetiga tegmaydi.
func TestPowerRejectedWakeLeavesOtherAction(t *testing.T) {
	f := newPower(t)
	d := f.bound(true, f.Site)
	shutdown := f.act("shutdown", f.siteScope(f.Site), nil)
	f.step(t0)
	f.node(d, false, "")
	f.mesh.SetWakeResult(d.node, meshcentral.PowerResult{Accepted: false, Reason: "wake_unsupported"})
	wake := f.act("wake", f.siteScope(f.Site), nil)
	f.step(t0.Add(time.Millisecond))
	eq(t, "wake", f.target(wake, d), "failed/wake_unsupported")
	eq(t, "shutdown", f.target(shutdown, d), "succeeded")
}

func TestPowerAtMostOnceAcrossRestart(t *testing.T) {
	f := newPower(t)
	d := f.bound(true, f.Site)
	id := f.act("reboot", f.siteScope(f.Site), nil)
	f.mesh.SetPowerFailing(true)
	f.step(t0)
	eq(t, "sent qoldi", f.target(id, d), "sent")
	f.mesh.SetPowerFailing(false)
	f.worker = f.newWorker()
	f.step(sec(5))
	f.step(sec(10))
	eq(t, "qayta yuborilmadi", f.sent(), 0)
	eq(t, "kuzatuvda", f.target(id, d), "sent")
}

func TestPowerDisconnectedAndOutage(t *testing.T) {
	f := newPower(t)
	d := f.bound(true, f.Site)
	id := f.act("shutdown", f.siteScope(f.Site), nil)
	f.connected = false
	f.step(t0)
	f.step(t0.Add(599_999 * time.Millisecond))
	eq(t, "uzilgan", f.target(id, d), "pending")
	f.step(t0.Add(600_001 * time.Millisecond))
	eq(t, "taslim", f.target(id, d), "failed/upstream_unavailable")
	f.connected = true
	f.step(t0.Add(600_002 * time.Millisecond))
	eq(t, "yuborilmadi", f.sent(), 0)
	eq(t, "tugadi", f.status(id), "completed")

	// Hub 3 soat ishlamadi: birinchi tick shundan keyin, kech yuborilmaydi.
	f.at = sec(1000)
	late := f.act("reboot", f.siteScope(f.Site), nil)
	f.step(sec(1000 + 3*3600))
	eq(t, "kech", f.target(late, d), "failed/upstream_unavailable")
	eq(t, "hech narsa", f.sent(), 0)
}

func TestPowerScheduledAndMissed(t *testing.T) {
	f := newPower(t)
	f.bound(true, f.Site)
	runAt := sec(60)
	id := f.act("shutdown", f.siteScope(f.Site), &runAt)
	f.step(sec(59))
	eq(t, "kutmoqda", f.status(id), "scheduled")
	f.step(runAt)
	eq(t, "boshlandi", f.status(id), "running")
	eq(t, "yuborildi", f.sent(), 1)

	f.at = t0 // yana kelajakdagi runAt
	late := f.act("reboot", f.siteScope(f.Site), &runAt)
	f.step(runAt.Add(600_001 * time.Millisecond))
	eq(t, "o‘tib ketgan", f.status(late), "missed")
	eq(t, "targetsiz", f.count(`SELECT 1 FROM power_action_targets WHERE action_id = $1`, late), 0)
	eq(t, "audit", f.count(`SELECT 1 FROM audit_events WHERE action = 'power.missed' AND actor_user_id IS NULL`), 1)
}

// schedule tashkilot jadvali: 2026-11-02 — dushanba; 15:05 Toshkent = 10:05Z.
func (f *pfixture) schedule() string {
	f.t.Helper()
	in := power.Request{Type: "shutdown", Scope: f.org(), Rule: &power.Rule{DaysOfWeek: []int{1, 2}, TimeOfDay: "15:05", Timezone: "Asia/Tashkent"}}
	status, body, err := f.service().CreateSchedule(f.t.Context(), f.admin, "corr", uuid.New(), in)
	if err != nil || status != 201 {
		f.t.Fatal(status, err)
	}
	var out struct{ ID string }
	if err := json.Unmarshal(body, &out); err != nil {
		f.t.Fatal(err)
	}
	return out.ID
}

// power-schedules.test.ts "two ticks create one action per occurrence": bir vaqtda ikki nusxa.
func TestPowerScheduleOncePerOccurrence(t *testing.T) {
	f := newPower(t)
	f.bound(true, f.Site)
	f.schedule()
	f.at = sec(5 * 60)
	var wg sync.WaitGroup
	for _, w := range []*Power{f.worker, f.newWorker()} {
		wg.Go(func() {
			if err := w.Tick(context.Background(), f.at); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	f.step(f.at.Add(time.Millisecond))
	eq(t, "amal", f.count(`SELECT 1 FROM power_actions WHERE schedule_id IS NOT NULL`), 1)
	eq(t, "yuborildi", f.sent(), 1)
}

// power-schedules.test.ts "one failing due schedule does not block the others".
func TestPowerFailingScheduleDoesNotBlockOthers(t *testing.T) {
	f := newPower(t)
	f.bound(true, f.Site)
	good, bad := f.schedule(), f.schedule()
	// Buzilgan vaqt zonasi; navbatda birinchi bo‘lsin (next_run_at bir soniya oldin).
	f.exec(`UPDATE power_schedules SET timezone = 'Mars/Base', next_run_at = next_run_at - interval '1 second' WHERE id = $1`, bad)
	f.step(sec(5 * 60))
	eq(t, "sog‘lom", f.count(`SELECT 1 FROM power_actions WHERE schedule_id = $1`, good), 1)
	eq(t, "buzilgan", f.count(`SELECT 1 FROM power_actions WHERE schedule_id = $1`, bad), 0)
}

// Jadval: vaqtida bitta amal, keyingi vaqt suriladi; kechikkan — `missed`.
func TestPowerScheduleRuns(t *testing.T) {
	f := newPower(t)
	f.bound(true, f.Site)
	f.schedule()
	f.step(sec(5 * 60))
	eq(t, "amal", f.count(`SELECT 1 FROM power_actions WHERE schedule_id IS NOT NULL AND status = 'running' AND requested_by IS NULL`), 1)
	eq(t, "yuborildi", f.sent(), 1)
	next := func() string {
		return f.one(`SELECT to_char(next_run_at AT TIME ZONE 'UTC', 'DD HH24:MI') FROM power_schedules`)
	}
	eq(t, "keyingi", next(), "03 10:05")
	f.step(sec(24*3600 + 16*60))
	eq(t, "kechikkan", f.count(`SELECT 1 FROM power_actions WHERE status = 'missed' AND completed_at IS NOT NULL`), 1)
	eq(t, "missed audit", f.one(`SELECT (correlation_id = 'power-' || target_id)::text FROM audit_events WHERE action = 'power.missed'`), "true")
	eq(t, "keyingi hafta", next(), "09 10:05")
}

func TestPowerSiteFailureIsIsolated(t *testing.T) {
	f := newPower(t)
	a, b := f.bound(true, f.Site), f.bound(true, f.OtherSite)
	f.mesh.SetFailingDomain("dom-b", true)
	id := f.act("shutdown", f.org(), nil)
	f.step(t0)
	eq(t, "sog‘lom bino", f.sent(), 1)
	for at := 5; at <= 600; at += 60 {
		f.step(sec(at))
	}
	eq(t, "kutmoqda", f.target(id, b), "pending")
	f.step(t0.Add(600_001 * time.Millisecond))
	eq(t, "taslim", f.target(id, b), "failed/upstream_unavailable")
	f.mesh.SetFailingDomain("dom-b", false)
	f.step(sec(700))
	eq(t, "faqat bir marta", f.sent(), 1)
	eq(t, "a o‘zgarmadi", f.target(id, a) != "pending", true)
}

func TestPowerFailedWaveYields(t *testing.T) {
	f := newPower(t)
	bad, good := f.Site, f.OtherSite
	if good < bad {
		bad, good = good, bad
	}
	for range 50 {
		f.bound(true, bad)
	}
	healthy := f.bound(true, good)
	id := f.act("shutdown", f.org(), nil)
	domain := ""
	if bad != f.Site {
		domain = "dom-b"
	}
	f.mesh.SetFailingDomain(domain, true)
	f.step(t0)
	eq(t, "nosoz bino", f.sent(), 0)
	f.step(sec(5))
	eq(t, "sog‘lom bino navbat oldi", f.sent(), 1)
	f.node(healthy, false, "")
	if good != f.Site {
		f.mesh.SetNode(healthy.node, meshcentral.FakeNode{Domain: "dom-b", Name: healthy.node})
	}
	f.step(sec(6))
	eq(t, "natija", f.target(id, healthy), "succeeded")
}

// To‘lqinlar o‘z vaqtida bo‘lsa uzun amal 10 daqiqadan keyin ham yuboriladi.
func TestPowerLongActionKeepsSending(t *testing.T) {
	f := newPower(t)
	for range 3 {
		f.bound(true, f.Site)
	}
	id := f.act("shutdown", f.siteScope(f.Site), nil)
	f.exec(`UPDATE power_actions SET next_wave_at = $2 WHERE id = $1`, id, sec(700))
	f.step(sec(700))
	eq(t, "yuborildi", f.sent(), 3)
}

func TestPowerOneSnapshotPerSitePerTick(t *testing.T) {
	f := newPower(t)
	for range 30 {
		f.bound(true, f.Site)
	}
	for range 30 {
		f.bound(true, f.OtherSite)
	}
	f.act("reboot", f.org(), nil)
	calls := f.mesh.ListCalls()
	f.step(t0)
	first := f.Site
	if f.OtherSite < first {
		first = f.OtherSite
	}
	// Yuborish parallel, tartib emas tarkib: to‘lqin (site, device) tartibida — birinchi binoning 30 tasi to‘liq kiradi.
	bySite := map[string]int{}
	for _, r := range f.mesh.PowerRequests() {
		bySite[r.SiteID]++
	}
	eq(t, "to‘lqin tarkibi", fmt.Sprint(bySite[first], " ", f.sent()), "30 50")
	eq(t, "har binoga bitta listDevices", f.mesh.ListCalls()-calls, 2)
}

// Dars tugashi amali: xonada yangi faol dars bo‘lsa yuborilmaydi, target bekor qilinadi.
func TestPowerLessonBusyCancels(t *testing.T) {
	f := newPower(t)
	d := f.bound(true, f.Site)
	f.exec(`UPDATE devices SET room_id = $2 WHERE id = $1`, d.device, f.Room)
	lesson := f.Lesson(t, f.Room, f.Teacher, t0.Add(-time.Hour))
	f.exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'timeout' WHERE id = $1`, lesson, t0)
	f.exec(`UPDATE lesson_devices SET released_at = $2 WHERE lesson_id = $1`, lesson, t0)
	action := f.one(`INSERT INTO power_actions (organization_id, type, scope, site_ids, status, run_at, lesson_id, created_at)
		VALUES ($1, 'reboot', jsonb_build_object('kind', 'devices', 'deviceIds', jsonb_build_array($2::text)), ARRAY[$3::uuid], 'scheduled', $4, $5, $4)
		RETURNING id`, f.Org, d.device, f.Site, t0, lesson)
	f.Lesson(t, f.Room, f.Teacher, t0)
	f.step(t0)
	eq(t, "bekor", f.target(action, d), "cancelled")
	eq(t, "yuborilmadi", f.sent(), 0)
}

// Kechikkan dars amali 2 daqiqadan keyin keyingi darsga tushmaydi.
func TestPowerLessonActionMissesAfterTwoMinutes(t *testing.T) {
	f := newPower(t)
	d := f.bound(true, f.Site)
	lesson := f.Lesson(t, f.Room, f.Teacher, t0.Add(-time.Hour))
	action := f.one(`INSERT INTO power_actions (organization_id, type, scope, site_ids, status, run_at, lesson_id, created_at)
		VALUES ($1, 'reboot', jsonb_build_object('kind', 'devices', 'deviceIds', jsonb_build_array($2::text)), ARRAY[$3::uuid], 'scheduled', $4, $5, $4)
		RETURNING id`, f.Org, d.device, f.Site, t0, lesson)
	f.step(t0.Add(2*time.Minute + time.Millisecond))
	eq(t, "o‘tib ketgan", f.status(action), "missed")
}

// Dars tugashi amali imtihon yozuvi yoqiq qurilmaga bormaydi (dars yo‘q bo‘lsa ham), yumshoq amaldan keyin yoqilsa majburiysi ham.
// Yopiq oyna to‘smaydi, admin qo‘lda buyurgan qayta yuklash esa boradi.
func TestPowerExamBusyCancelsLessonRestart(t *testing.T) {
	f := newPower(t)
	open := func(d boundDevice) {
		f.exec(`INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, $4, $5)`,
			d.device, f.Org, f.Site, f.at, f.Admin)
	}
	restart := func(d boundDevice) string {
		f.exec(`UPDATE devices SET room_id = $2 WHERE id = $1`, d.device, f.Room)
		lesson := f.Lesson(t, f.Room, f.Teacher, f.at.Add(-time.Hour))
		f.exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'timeout' WHERE id = $1`, lesson, f.at)
		f.exec(`UPDATE lesson_devices SET released_at = $2 WHERE lesson_id = $1`, lesson, f.at)
		return f.one(`INSERT INTO power_actions (organization_id, type, scope, site_ids, status, run_at, lesson_id, created_at)
			VALUES ($1, 'reboot', jsonb_build_object('kind', 'devices', 'deviceIds', jsonb_build_array($2::text)), ARRAY[$3::uuid], 'scheduled', $4, $5, $4)
			RETURNING id`, f.Org, d.device, f.Site, f.at, lesson)
	}
	exam := f.bound(true, f.Site)
	action := restart(exam)
	open(exam)
	f.mesh.BeforeList = func() { f.mesh.BeforeList, f.at = nil, sec(9) } // ro‘yxat sekin keldi
	f.step(t0)
	eq(t, "imtihonda bekor", f.target(action, exam), "cancelled")
	eq(t, "tugash yuborishdan oldin emas", f.one(`SELECT finished_at >= sent_at FROM power_action_targets WHERE action_id = $1`, action), "true")
	eq(t, "yuborilmadi", f.sent(), 0)

	f.at = sec(10)
	manual := f.act("reboot", power.Scope{Kind: "devices", IDs: []string{exam.device}}, nil)
	f.step(sec(10))
	eq(t, "qo‘lda", f.target(manual, exam), "sent")
	eq(t, "qo‘lda yuborildi", f.sent(), 1)

	late := f.bound(true, f.Site)
	f.at = sec(20)
	open(late)
	f.exec(`UPDATE device_recordings SET disabled_at = $2 WHERE device_id = $1`, late.device, sec(21))
	f.at = sec(30)
	action = restart(late)
	f.step(sec(30))
	eq(t, "yopiq oyna", f.target(action, late), "sent")
	eq(t, "yopiq oyna yuborildi", f.sent(), 2)
	open(late)
	f.step(sec(90))
	eq(t, "majburiy bosqich", f.target(action, late), "cancelled")
	forced := f.mesh.ForcedRequests()
	eq(t, "majburlangan", len(forced), 1)
	eq(t, "faqat qo‘lda buyurilgani", forced[0].Upstream.NodeID, exam.node)
}
