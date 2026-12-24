package workers

import (
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	arch "github.com/humoyun-dev/net-school/apps/hub-go/internal/archive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessonfiles"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
	"github.com/humoyun-dev/net-school/apps/hub-go/media"
	"github.com/humoyun-dev/net-school/apps/hub-go/recordings"
)

// mfixture maintenance.test.ts muhiti: soat qo‘lda suriladi, ishchi va dars servisi bir soatdan foydalanadi.
type mfixture struct {
	*testdb.Classroom
	t    *testing.T
	at   time.Time
	m    *Maintenance
	room string
}

func (f *mfixture) clock() time.Time { return f.at }

func newMaintenance(t *testing.T) *mfixture {
	c := testdb.NewClassroom(t)
	f := &mfixture{Classroom: c, t: t, at: time.Now().UTC().Truncate(time.Millisecond), room: c.Room}
	f.m = &Maintenance{DB: c.DB, Now: f.clock, Lessons: &lessons.Service{DB: c.DB, Now: f.clock}}
	return f
}

func (f *mfixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.DB.Exec(query, args...); err != nil {
		f.t.Fatalf("%v\n%s", err, query)
	}
}

func (f *mfixture) one(query string, args ...any) (v string) {
	f.t.Helper()
	if err := f.DB.QueryRow(query, args...).Scan(&v); err != nil {
		f.t.Fatalf("%v\n%s", err, query)
	}
	return v
}

func (f *mfixture) count(query string, args ...any) (n int) {
	f.t.Helper()
	if err := f.DB.QueryRow(`SELECT count(*) FROM (`+query+`) q`, args...).Scan(&n); err != nil {
		f.t.Fatalf("%v\n%s", err, query)
	}
	return n
}

func (f *mfixture) tick(at time.Time) Result {
	f.t.Helper()
	f.at = at
	res, err := f.m.Tick(f.t.Context(), at)
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

func (f *mfixture) command(lesson string, expires time.Time, targets map[string]string) string {
	f.t.Helper()
	id := f.one(`INSERT INTO commands (organization_id, site_id, lesson_id, issued_by, type, payload, issued_at, expires_at)
		VALUES ($1, $2, $3, $4, 'message.show', '{}', $5, $6) RETURNING id`, f.Org, f.Site, lesson, f.Teacher, f.at, expires)
	for device, status := range targets {
		f.exec(`INSERT INTO command_targets (command_id, device_id, organization_id, status, updated_at) VALUES ($1, $2, $3, $4, $5)`,
			id, device, f.Org, status, f.at)
	}
	return id
}

func eq[T comparable](t *testing.T, name string, got, want T) {
	t.Helper()
	if got != want {
		t.Fatalf("%s: %v, kutilgan %v", name, got, want)
	}
}

func TestMaintenanceExpiresTargetsAtDeadline(t *testing.T) {
	f := newMaintenance(t)
	a, b := f.Device(t, f.Room, &f.at), f.Device(t, f.Room, &f.at)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
	cmd := f.command(lesson, f.at.Add(10*time.Second), map[string]string{a: "pending", b: "succeeded"})
	// Terminal receipt (b) ga tegilmaydi; chegaradan oldin hech narsa.
	eq(t, "muddatdan oldin", f.tick(f.at.Add(9_999*time.Millisecond)).ExpiredTargets, 0)
	eq(t, "muddatda", f.tick(f.at.Add(10*time.Second)).ExpiredTargets, 1)
	eq(t, "a", f.one(`SELECT status FROM command_targets WHERE command_id = $1 AND device_id = $2`, cmd, a), "expired")
	eq(t, "b", f.one(`SELECT status FROM command_targets WHERE command_id = $1 AND device_id = $2`, cmd, b), "succeeded")
	eq(t, "voqea", f.one(`SELECT data::text FROM events WHERE type = 'command.target_updated'`),
		`{"status": "expired", "deviceId": "`+a+`", "commandId": "`+cmd+`"}`)
	eq(t, "notify.rooms", f.one(`SELECT payload::text FROM outbox WHERE topic = 'notify.rooms'`), `{"roomIds": ["`+f.Room+`"]}`)
	eq(t, "qayta", f.tick(f.at.Add(20*time.Second)).ExpiredTargets, 0)
}

func TestMaintenanceEndsOverdueLesson(t *testing.T) {
	f := newMaintenance(t)
	dev := f.Device(t, f.Room, &f.at)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
	end := f.at.Add(90 * time.Minute)
	eq(t, "muddatdan oldin", f.tick(end.Add(-time.Millisecond)).EndedLessons, 0)
	eq(t, "muddatda", f.tick(end).EndedLessons, 1)
	eq(t, "dars", f.one(`SELECT status || '/' || end_reason || '/' || coalesce(ended_by::text, 'null') FROM lessons WHERE id = $1`, lesson), "ended/timeout/null")
	eq(t, "qurilma bo‘shadi", f.count(`SELECT 1 FROM lesson_devices WHERE device_id = $1 AND released_at IS NULL`, dev), 0)
	eq(t, "audit", f.one(`SELECT coalesce(actor_user_id::text, 'null') || '/' || (details->>'reason') FROM audit_events WHERE action = 'lesson.end'`), "null/timeout")
	// Vaqt tugab yopilsa o‘qituvchiga qaror uchun 10 daqiqa beriladi (EndLesson reason=timeout).
	eq(t, "qayta", f.tick(end.Add(time.Minute)).EndedLessons, 0)
}

func TestMaintenanceClosesExpiredRemoteSessions(t *testing.T) {
	f := newMaintenance(t)
	dev := f.Device(t, f.Room, &f.at)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
	open := func(status string, expires time.Time) string {
		return f.one(`INSERT INTO remote_sessions (organization_id, site_id, room_id, lesson_id, device_id, actor_user_id, mode, status, opened_at, expires_at)
			VALUES ($1, $2, $3, $4, $5, $6, 'view', $7, $8, $9) RETURNING id`, f.Org, f.Site, f.Room, lesson, dev, f.Teacher, status, f.at, expires)
	}
	stale, fresh := open("active", f.at.Add(time.Minute)), open("opening", f.at.Add(10*time.Minute))
	f.exec(`INSERT INTO control_leases (device_id, organization_id, session_id, fencing, acquired_at, expires_at) VALUES ($1, $2, $3, 1, $4, $5)`,
		dev, f.Org, stale, f.at, f.at.Add(time.Minute))
	eq(t, "muddatdan oldin", f.tick(f.at.Add(59*time.Second)).ExpiredSessions, 0)
	eq(t, "muddatda", f.tick(f.at.Add(time.Minute)).ExpiredSessions, 1)
	eq(t, "yopildi", f.one(`SELECT status || '/' || close_reason FROM remote_sessions WHERE id = $1`, stale), "closed/lease_expired")
	eq(t, "ochiq", f.one(`SELECT status FROM remote_sessions WHERE id = $1`, fresh), "opening")
	eq(t, "lease", f.count(`SELECT 1 FROM control_leases`), 0)
	eq(t, "voqea", f.one(`SELECT data->>'reason' FROM events WHERE type = 'remote_session.closed'`), "lease_expired")
	eq(t, "revoke", f.one(`SELECT payload->>'sessionId' FROM outbox WHERE topic = 'remote.revoke'`), stale)
	eq(t, "audit", f.one(`SELECT coalesce(actor_user_id::text, 'null') || '/' || (details->>'reason') FROM audit_events WHERE action = 'remote_session.close'`), "null/lease_expired")
	if c := f.one(`SELECT correlation_id FROM audit_events WHERE action = 'remote_session.close'`); !strings.HasPrefix(c, "maintenance-") {
		t.Fatal(c)
	}
}

type fakeRooms struct{ created, deleted []string }

func (r *fakeRooms) CreateRoom(_ context.Context, name string, _ int, _ time.Time) error {
	r.created = append(r.created, name)
	return nil
}
func (r *fakeRooms) DeleteRoom(_ context.Context, name string, _ time.Time) error {
	r.deleted = append(r.deleted, name)
	return nil
}

func TestMaintenanceExpiresUnrenewedShows(t *testing.T) {
	f := newMaintenance(t)
	cfg := &media.Config{URL: "http://livekit.internal:7880", APIKey: "k", APISecret: strings.Repeat("s", 32)}
	f.m.Media = &media.Service{DB: f.DB, Now: f.clock, Config: cfg, Rooms: &fakeRooms{}}
	idle := f.Lesson(t, f.Room, f.Teacher, f.at)
	other := f.Lesson(t, f.OtherRoom, f.OtherRoomTeacher, f.at)
	show := func(lesson string, seen time.Time, presenter any) string {
		id := f.one(`SELECT gen_random_uuid()::text`)
		f.exec(`UPDATE lessons SET show_id = $2, show_seen_at = $3, show_device_id = $4 WHERE id = $1`, lesson, id, seen, presenter)
		return id
	}
	cleared := func(lesson string) bool {
		return f.count(`SELECT 1 FROM lessons WHERE id = $1 AND show_id IS NULL AND show_seen_at IS NULL AND show_device_id IS NULL`, lesson) == 1
	}
	// Lease 30 s: 29.999 s tirik, 30 s tugagan (o‘qituvchi ekrani, taqdim etuvchi yo‘q).
	show(idle, f.at.Add(-29_999*time.Millisecond), nil)
	f.tick(f.at)
	eq(t, "tirik", cleared(idle), false)
	stale := show(idle, f.at.Add(-30*time.Second), nil)
	f.tick(f.at)
	eq(t, "tugagan", cleared(idle), true)
	eq(t, "media.close", f.one(`SELECT payload->>'roomName' FROM outbox WHERE topic = 'media.close'`), stale)
	// Taqdim etuvchi kompyuter yo‘qolsa (yurak urishi yo‘q yoki 60 s dan eski) yangilangan ko‘rsatuv ham tugaydi.
	beat := func(age time.Duration) string {
		at := f.at.Add(-age)
		return f.Device(t, f.OtherRoom, &at)
	}
	show(other, f.at, beat(59_999*time.Millisecond))
	f.tick(f.at)
	eq(t, "taqdim etuvchi tirik", cleared(other), false)
	show(other, f.at, beat(time.Minute))
	f.tick(f.at)
	eq(t, "taqdim etuvchi eskirgan", cleared(other), true)
	show(other, f.at, f.Device(t, f.OtherRoom, nil))
	f.tick(f.at)
	eq(t, "taqdim etuvchi yurak urishsiz", cleared(other), true)
	eq(t, "media.close soni", f.count(`SELECT 1 FROM outbox WHERE topic = 'media.close'`), 3)
	// Ekran uzatish o‘chiq bo‘lsa (LIVEKIT_URL yo‘q) Nest expireShows hech narsa qilmaydi.
	f.m.Media = &media.Service{DB: f.DB, Now: f.clock}
	show(idle, f.at.Add(-time.Hour), nil)
	f.tick(f.at)
	eq(t, "o‘chiq", cleared(idle), false)
}

func TestMaintenancePurge(t *testing.T) {
	f := newMaintenance(t)
	day := 24 * time.Hour
	ago := func(d time.Duration) time.Time { return f.at.Add(-d) }
	for key, created := range map[string]time.Time{"old-key-1": ago(day), "new-key-1": ago(day - time.Millisecond)} {
		f.exec(`INSERT INTO idempotency_keys (actor_user_id, scope, key, request_hash, created_at) VALUES ($1, 's', $2, 'h', $3)`, f.Teacher, key, created)
	}
	outboxRow := func(created time.Time, processed *time.Time) {
		f.exec(`INSERT INTO outbox (organization_id, topic, payload, created_at, next_attempt_at, processed_at) VALUES ($1, 'notify.rooms', '{}', $2, $2, $3)`, f.Org, created, processed)
	}
	p1, p2 := ago(day), ago(day-time.Millisecond)
	outboxRow(ago(day), &p1)
	outboxRow(ago(day), &p2)
	outboxRow(ago(9*day), nil) // bajarilmagan eski qator o‘chirilmaydi
	for _, at := range []time.Time{ago(7 * day), ago(7*day - time.Millisecond)} {
		f.exec(`INSERT INTO events (organization_id, site_id, room_id, type, data, at) VALUES ($1, $2, $3, 'lesson.started', '{}', $4)`, f.Org, f.Site, f.Room, at)
	}
	for _, until := range []time.Time{f.at, f.at.Add(time.Millisecond)} {
		f.exec(`INSERT INTO thumbnail_watches (device_id, organization_id, watched_until) VALUES ($1, $2, $3)`, f.Device(t, f.Room, nil), f.Org, until)
	}
	for i, expires := range []time.Time{f.at, f.at.Add(time.Millisecond)} {
		f.exec(`INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at) VALUES ($1, $2, $3, $4)`, f.Teacher, []byte{byte(i)}, f.at, expires)
	}
	eq(t, "o‘chirildi", f.tick(f.at).Purged, 5)
	eq(t, "sessiya", f.count(`SELECT 1 FROM auth_sessions WHERE expires_at > $1`, f.at), 1)
	eq(t, "eski sessiya", f.count(`SELECT 1 FROM auth_sessions`), 1)
	eq(t, "kuzatuv", f.count(`SELECT 1 FROM thumbnail_watches`), 1)
	eq(t, "kalit", f.one(`SELECT key FROM idempotency_keys`), "new-key-1")
	eq(t, "outbox", f.count(`SELECT 1 FROM outbox`), 2)
	eq(t, "voqealar", f.count(`SELECT 1 FROM events`), 1)
}

func TestMaintenancePurgeRunsAtMostOncePerMinute(t *testing.T) {
	f := newMaintenance(t)
	f.tick(f.at)
	f.exec(`INSERT INTO idempotency_keys (actor_user_id, scope, key, request_hash, created_at) VALUES ($1, 's', 'old-key-2', 'h', $2)`, f.Teacher, f.at.Add(-48*time.Hour))
	eq(t, "30 s", f.tick(f.at.Add(30*time.Second)).Purged, 0)
	eq(t, "60 s", f.tick(f.at.Add(time.Minute)).Purged, 1)
	// Soat orqaga ketsa tozalash to‘xtab qolmaydi.
	f.exec(`INSERT INTO idempotency_keys (actor_user_id, scope, key, request_hash, created_at) VALUES ($1, 's', 'old-key-3', 'h', $2)`, f.Teacher, f.at.Add(-48*time.Hour))
	eq(t, "orqaga", f.tick(f.at.Add(-time.Hour)).Purged, 1)
}

func TestMaintenanceAuditsExpiredAccountSuspensionAndCampusActions(t *testing.T) {
	f := newMaintenance(t)
	dev := f.Device(t, f.Room, &f.at)
	ends := f.at.Add(time.Minute)
	action := f.one(`INSERT INTO account_actions (organization_id, type, accounts, scope, site_ids, requested_by, created_at, expires_at)
		VALUES ($1, 'demote', '["ali"]', '{}', '[]', $2, $3, $4) RETURNING id`, f.Org, f.Admin, f.at, ends)
	f.exec(`INSERT INTO account_action_targets (action_id, device_id, organization_id, site_id, status, updated_at) VALUES ($1, $2, $3, $4, 'pending', $5)`, action, dev, f.Org, f.Site, f.at)
	susp := f.one(`INSERT INTO app_block_suspensions (organization_id, site_id, scope, created_by, created_at, ends_at) VALUES ($1, $2, '{}', $3, $4, $5) RETURNING id`,
		f.Org, f.Site, f.Admin, f.at, ends)
	hub := f.one(`INSERT INTO campus_hubs (organization_id, name, public_key, created_by) VALUES ($1, 'Markaz', '\x01', $2) RETURNING id`, f.Org, f.Admin)
	camp := func(status string, expires time.Time) string {
		return f.one(`INSERT INTO campus_actions (organization_id, hub_id, kind, payload, requested_by, created_at, expires_at, status, updated_at)
			VALUES ($1, $2, 'power', '{}', $3, $4, $5, $6, $4) RETURNING id`, f.Org, hub, f.Admin, f.at, expires, status)
	}
	undelivered, unanswered := camp("pending", ends), camp("delivered", ends)
	delivered := camp("delivered", ends)
	f.exec(`UPDATE campus_actions SET result = '{"code":"done","summary":{}}' WHERE id = $1`, delivered)

	start := f.at
	f.tick(start.Add(time.Minute - time.Millisecond))
	eq(t, "hali muddat bor", f.count(`SELECT 1 FROM audit_events WHERE action IN ('account.result', 'policy.app_block_expired', 'campus.action_expired')`), 0)
	f.tick(ends)
	eq(t, "hisob nishoni", f.one(`SELECT status || '/' || (finished_at IS NOT NULL)::text FROM account_action_targets`), "expired/true")
	eq(t, "hisob audit", f.one(`SELECT result || '/' || target_id || '/' || (details::text) FROM audit_events WHERE action = 'account.result'`),
		"failed/"+dev+`/{"type": "demote", "status": "expired", "actionId": "`+action+`"}`)
	eq(t, "taqiq audit", f.one(`SELECT target_id || '/' || (details->>'endsAt') FROM audit_events WHERE action = 'policy.app_block_expired'`),
		susp+"/"+ends.Format("2006-01-02T15:04:05.000Z"))
	eq(t, "kampus yetkazilmagan", f.one(`SELECT status || '/' || (result->>'code') FROM campus_actions WHERE id = $1`, undelivered), "expired/not_delivered")
	// Yetkazilgan, lekin javobsiz amal 10 daqiqadan keyin; javobi borga tegilmaydi.
	eq(t, "kampus javobsiz hali", f.one(`SELECT status FROM campus_actions WHERE id = $1`, unanswered), "delivered")
	f.tick(start.Add(11 * time.Minute))
	eq(t, "kampus javobsiz", f.one(`SELECT status || '/' || (result->>'code') FROM campus_actions WHERE id = $1`, unanswered), "expired/no_answer")
	eq(t, "kampus javobli", f.one(`SELECT status FROM campus_actions WHERE id = $1`, delivered), "delivered")
	eq(t, "kampus audit", f.count(`SELECT 1 FROM audit_events WHERE action = 'campus.action_expired' AND site_id IS NULL AND actor_user_id IS NULL`), 2)
	// Bir marta: qayta tick yangi audit yozmaydi.
	before := f.count(`SELECT 1 FROM audit_events`)
	f.tick(start.Add(12 * time.Minute))
	eq(t, "takror", f.count(`SELECT 1 FROM audit_events`), before)
}

func TestMaintenanceAdvancesSoftwareRollouts(t *testing.T) {
	f := newMaintenance(t)
	pkg := f.one(`INSERT INTO software_packages (organization_id, name, version, file_name, size, sha256, created_by, created_at)
		VALUES ($1, 'p', '1', 'p.msi', 1, 'sha', $2, $3) RETURNING id`, f.Org, f.Admin, f.at)
	action := func(typ string) string {
		return f.one(`INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
			VALUES ($1, $2, $3, '{}', '[]', 1, 'running', $4, $5, $5) RETURNING id`, f.Org, pkg, typ, f.Admin, f.at)
	}
	target := func(act, dev string, batch int, status string, released, fetched *time.Time) {
		f.exec(`INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, released_at, fetched_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, act, dev, f.Org, f.Site, batch, status, released, fetched, f.at)
	}
	status := func(act string) string { return f.one(`SELECT status FROM software_actions WHERE id = $1`, act) }
	tstatus := func(act, dev string) string {
		return f.one(`SELECT status FROM software_action_targets WHERE action_id = $1 AND device_id = $2`, act, dev)
	}
	released := f.at

	// 1) Birinchi partiya hech narsani isbotlamasa to‘xtaydi (FETCH_WAIT 15 daqiqadan keyin) va audit yoziladi.
	d1, d2 := f.Device(t, f.Room, &f.at), f.Device(t, f.Room, &f.at)
	paused := action("install")
	target(paused, d1, 0, "pending", &released, nil)
	target(paused, d2, 1, "queued", nil, nil)
	f.tick(f.at.Add(15*time.Minute - time.Millisecond))
	eq(t, "kutilmoqda", status(paused), "running")
	f.tick(f.at.Add(15 * time.Minute))
	eq(t, "to‘xtadi", status(paused), "paused")
	eq(t, "pause audit", f.one(`SELECT coalesce(site_id::text, 'null') || '/' || target_id || '/' || (details::text) FROM audit_events WHERE action = 'software.pause'`),
		"null/"+paused+`/{"done": 0, "batch": 0, "failed": 0}`)

	// 2) Birinchi partiya bajarilgan: keyingisi ochiladi.
	d3, d4 := f.Device(t, f.Room, &f.at), f.Device(t, f.Room, &f.at)
	rolling := action("install")
	target(rolling, d3, 0, "done", &released, nil)
	target(rolling, d4, 1, "queued", nil, nil)
	f.tick(f.at.Add(16 * time.Minute))
	eq(t, "ochildi", tstatus(rolling, d4), "pending")
	eq(t, "davom", status(rolling), "running")

	// 3) Oflayn kompyuter 24 soatdan keyin expired, amal yakunlanadi; natija auditi har nishon uchun alohida.
	d5 := f.Device(t, f.Room, nil)
	old := f.at.Add(-25 * time.Hour)
	stale := action("install")
	target(stale, d5, 0, "pending", &old, nil)
	f.tick(f.at.Add(17 * time.Minute))
	eq(t, "muddat", tstatus(stale, d5), "expired")
	eq(t, "yakun", status(stale), "completed")
	eq(t, "software.result", f.one(`SELECT result || '/' || (details::text) FROM audit_events WHERE action = 'software.result' AND target_id = $1`, d5),
		`failed/{"outcome": "expired", "actionId": "`+stale+`"}`)

	// 4) NetSchool yangilanishi: darsdagi kompyuter "javob bermadi" hisoblanmaydi, kutish vaqti dars tugagach boshlanadi.
	d6 := f.Device(t, f.Room, &f.at)
	f.Lesson(t, f.Room, f.Teacher, f.at)
	f.exec(`UPDATE lesson_devices SET released_at = NULL WHERE device_id = $1`, d6)
	update := action("update")
	target(update, d6, 0, "pending", &old, nil)
	f.tick(f.at.Add(18 * time.Minute))
	eq(t, "darsda", tstatus(update, d6), "pending")
	eq(t, "kutish yangilandi", f.count(`SELECT 1 FROM software_action_targets WHERE action_id = $1 AND released_at > $2`, update, old), 1)

	// Darssiz imtihon yozuvidagi kompyuter ham shunday; o‘chirilgach kutish odatdagidek tugaydi.
	d7 := f.Device(t, "", nil)
	f.exec(`INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by) VALUES ($1, $2, $3, $4, $5)`, d7, f.Org, f.Site, f.at, f.Admin)
	examUpdate := action("update")
	target(examUpdate, d7, 0, "pending", &old, nil)
	f.tick(f.at.Add(19 * time.Minute))
	eq(t, "imtihonda", tstatus(examUpdate, d7), "pending")
	f.exec(`UPDATE device_recordings SET disabled_at = $1`, f.at)
	f.tick(f.at.Add(25 * time.Hour))
	eq(t, "imtihondan keyin", tstatus(examUpdate, d7), "expired")
}

func TestMaintenanceOneFailingStepDoesNotStopOthers(t *testing.T) {
	f := newMaintenance(t)
	f.Device(t, f.Room, &f.at)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
	f.exec(`DROP TABLE app_block_suspensions CASCADE`)
	end := f.at.Add(90 * time.Minute)
	f.at = end
	_, err := f.m.Tick(t.Context(), end)
	if err == nil || !strings.Contains(err.Error(), "app_block_suspensions") {
		t.Fatalf("xato kutilgan edi: %v", err)
	}
	eq(t, "dars baribir yopildi", f.one(`SELECT status || '/' || end_reason FROM lessons WHERE id = $1`, lesson), "ended/timeout")
}

func TestMaintenancePurgesLessonFilesAndRecordings(t *testing.T) {
	f := newMaintenance(t)
	files, archive := t.TempDir(), t.TempDir()
	f.m.Files = &lessonfiles.Store{Dir: files, RetentionDays: 30}
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	dev := f.Device(t, f.Room, &f.at)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
	day := 24 * time.Hour
	file := func(status string, created time.Time) string {
		id := f.one(`INSERT INTO lesson_files (organization_id, site_id, lesson_id, kind, name, size, sha256, status, created_at)
			VALUES ($1, $2, $3, 'material', 'a.txt', 3, 'sha', $4, $5) RETURNING id`, f.Org, f.Site, lesson, status, created)
		writeFile(t, files, id)
		return id
	}
	expired, pendingOld, pendingNew, keep := file("ready", f.at.Add(-30*day-time.Second)), file("pending", f.at.Add(-time.Hour-time.Second)),
		file("pending", f.at.Add(-time.Hour+time.Second)), file("ready", f.at.Add(-29*day))
	rec := func(seq int, status string, started time.Time, size int) string {
		id := f.one(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
			VALUES ($1, $2, $3, $4, $5, 1000, $6, 'sha', $7, $5) RETURNING id`, f.Org, f.Site, dev, seq, started, size, status)
		writeFile(t, archive, id)
		return id
	}
	oldRec, newRec := rec(1, "ready", f.at.Add(-7*day-time.Second), 10), rec(2, "ready", f.at.Add(-day), 10)
	pendingRec := rec(3, "pending", f.at.Add(-2*time.Hour), 10)
	f.exec(`INSERT INTO lesson_recording_grants (organization_id, site_id, lesson_id, device_id, starts_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6)`, f.Org, f.Site, lesson, dev, f.at.Add(-9*day), f.at.Add(-8*day))
	// Qatorsiz fayllar: eski yetim o‘chadi, yangisi qoladi; yuklashning eski vaqtinchalik fayli o‘chadi.
	orphanOld, orphanNew, tempOld := f.one(`SELECT gen_random_uuid()::text`), f.one(`SELECT gen_random_uuid()::text`), ".upload-"+f.one(`SELECT gen_random_uuid()::text`)
	writeFile(t, archive, orphanOld)
	writeFile(t, archive, orphanNew)
	writeFile(t, archive, tempOld)
	age(t, archive, orphanOld, f.at.Add(-8*day))
	age(t, archive, tempOld, f.at.Add(-2*time.Hour))
	writeFile(t, archive, "notes.txt") // UUID emas: tegilmaydi
	age(t, archive, "notes.txt", f.at.Add(-100*day))

	res := f.tick(f.at)
	// 4 ta yozuv + 2 ta yetim (eski yetim va vaqtinchalik fayl) = lesson_files: 2; recordings: 2 + 2.
	eq(t, "tozalandi", res.Purged, 2+2+2)
	for _, id := range []string{expired, pendingOld} {
		eq(t, "fayl qatori "+id, f.count(`SELECT 1 FROM lesson_files WHERE id = $1`, id), 0)
		eq(t, "fayl diskda", exists(files, id), false)
	}
	for _, id := range []string{pendingNew, keep} {
		eq(t, "fayl qoldi "+id, f.count(`SELECT 1 FROM lesson_files WHERE id = $1`, id), 1)
		eq(t, "fayl diskda "+id, exists(files, id), true)
	}
	for _, id := range []string{oldRec, pendingRec} {
		eq(t, "yozuv qatori "+id, f.count(`SELECT 1 FROM lesson_recordings WHERE id = $1`, id), 0)
		eq(t, "yozuv diskda", exists(archive, id), false)
	}
	eq(t, "yangi yozuv", exists(archive, newRec), true)
	eq(t, "grant", f.count(`SELECT 1 FROM lesson_recording_grants`), 0)
	eq(t, "yangi yetim", exists(archive, orphanNew), true)
	eq(t, "eski yetim", exists(archive, orphanOld), false)
	eq(t, "vaqtinchalik", exists(archive, tempOld), false)
	eq(t, "boshqa fayl", exists(archive, "notes.txt"), true)
	eq(t, "arxiv belgisi", exists(archive, arch.Sentinel) && exists(files, arch.Sentinel), true)
}

func TestMaintenanceRecordingsQuotaKeepsNewestSegments(t *testing.T) {
	f := newMaintenance(t)
	archive := t.TempDir()
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 25}
	dev := f.Device(t, f.Room, &f.at)
	ids := make([]string, 4)
	for i := range ids {
		created := f.at.Add(-time.Duration(4-i) * time.Hour)
		ids[i] = f.one(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
			VALUES ($1, $2, $3, $4, $5, 1000, 10, 'sha', 'ready', $5) RETURNING id`, f.Org, f.Site, dev, i, created)
		writeFile(t, archive, ids[i])
	}
	f.tick(f.at)
	// Yangisidan boshlab sig‘adigan bo‘laklar (2 × 10 ≤ 25) qoladi.
	for i, id := range ids {
		eq(t, "yozuv "+id, exists(archive, id), i >= 2)
		eq(t, "qator "+id, f.count(`SELECT 1 FROM lesson_recordings WHERE id = $1`, id), map[bool]int{true: 1, false: 0}[i >= 2])
	}
}

// Katalog ulanmagan bo‘lsa ENOENT faylning o‘chganini isbotlamaydi: qator va hajm qoladi (keyingi tick qayta urinadi).
func TestMaintenanceRecordingsKeepRowsWhileArchiveIsUnmounted(t *testing.T) {
	f := newMaintenance(t)
	f.m.Recordings = &recordings.Store{Dir: t.TempDir() + "/missing", RetentionDays: 7, QuotaBytes: 1 << 40}
	dev := f.Device(t, f.Room, &f.at)
	f.exec(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 1, $4, 1000, 10, 'sha', 'ready', $4)`, f.Org, f.Site, dev, f.at.Add(-8*24*time.Hour))
	eq(t, "o‘chirilmadi", f.tick(f.at).Purged, 0)
	eq(t, "qator", f.one(`SELECT status FROM lesson_recordings`), "deleting")
}

func TestMaintenanceArchiveScanIsHourly(t *testing.T) {
	f := newMaintenance(t)
	archive := t.TempDir()
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	hour := f.at.Truncate(time.Hour).Add(time.Hour) // soat chegarasidan keyingi bosqich
	f.tick(hour)                                    // birinchi tick: skan
	orphan := f.one(`SELECT gen_random_uuid()::text`)
	writeFile(t, archive, orphan)
	age(t, archive, orphan, hour.Add(-8*24*time.Hour))
	f.tick(hour.Add(2 * time.Minute)) // tozalash yurdi, lekin soat o‘tmagan: skan yo‘q
	eq(t, "skan yo‘q", exists(archive, orphan), true)
	eq(t, "skan", f.tick(hour.Add(time.Hour)).Purged, 1)
	eq(t, "yetim o‘chdi", exists(archive, orphan), false)
}

func writeFile(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func age(t *testing.T, dir, name string, at time.Time) {
	t.Helper()
	if err := os.Chtimes(filepath.Join(dir, name), at, at); err != nil {
		t.Fatal(err)
	}
}

func exists(dir, name string) bool {
	_, err := os.Stat(filepath.Join(dir, name))
	return err == nil
}

// recordings-device.test.ts: o‘chirish xatosi (nom katalog bo‘lib qolgan) qayta uriniladi va faqat tugagan o‘chirishlar sanaladi.
func TestMaintenanceRecordingsRetryUnlinkErrors(t *testing.T) {
	f := newMaintenance(t)
	archive := t.TempDir()
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	dev := f.Device(t, f.Room, &f.at)
	id := f.one(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 1, $4, 1000, 10, 'sha', 'ready', $4) RETURNING id`, f.Org, f.Site, dev, f.at.Add(-8*24*time.Hour))
	if err := os.Mkdir(filepath.Join(archive, id), 0o700); err != nil {
		t.Fatal(err)
	}
	eq(t, "xato", f.tick(f.at).Purged, 0)
	eq(t, "qator", f.one(`SELECT status FROM lesson_recordings WHERE id = $1`, id), "deleting")
	os.Remove(filepath.Join(archive, id))
	writeFile(t, archive, id)
	eq(t, "tiklangach", f.tick(f.at.Add(time.Minute)).Purged, 1)
	eq(t, "fayl", exists(archive, id), false)
	eq(t, "takror", f.tick(f.at.Add(2*time.Minute)).Purged, 0)
}

// Kvota qisqarsa bir necha sahifa (500) o‘chiriladi va eng yangi bo‘laklar qoladi.
func TestMaintenanceRecordingsDrainsMultiplePages(t *testing.T) {
	f := newMaintenance(t)
	archive := t.TempDir()
	writeFile(t, archive, arch.Sentinel) // ulangan (hozircha bo‘sh) hajm
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 10_000}
	dev := f.Device(t, f.Room, &f.at)
	f.exec(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		SELECT $1, $2, $3, n, $4::timestamptz + n * interval '1 millisecond', 1, 5000, 'sha', 'ready', $4::timestamptz + n * interval '1 millisecond'
		FROM generate_series(0, 502) n`, f.Org, f.Site, dev, f.at.Add(-time.Second))
	eq(t, "o‘chirildi", f.tick(f.at).Purged, 501)
	eq(t, "qoldi", f.count(`SELECT 1 FROM lesson_recordings WHERE seq >= 501`), 2)
	eq(t, "jami", f.count(`SELECT 1 FROM lesson_recordings`), 2)
}

// logs sinov davomida log chiqishini yig‘adi.
func logs(t *testing.T) *strings.Builder {
	t.Helper()
	var out strings.Builder
	log.SetOutput(&out)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return &out
}

// Hub arxiv hajmisiz ishga tushsa papka bo‘sh va mavjud: ENOENT "o‘chgan" deb o‘qilmaydi, qatorlar saqlanadi va ogohlantirish
// o‘tishga bir marta yoziladi. Belgi fayli (`.netschool-archive`) bo‘lsa Nest bilan bir xil xatti-harakat.
func TestMaintenanceEmptyArchiveWithRowsKeepsRowsUntilSentinel(t *testing.T) {
	f := newMaintenance(t)
	archive, files := t.TempDir(), t.TempDir()
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	f.m.Files = &lessonfiles.Store{Dir: files, RetentionDays: 30}
	dev := f.Device(t, f.Room, &f.at)
	lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
	day := 24 * time.Hour
	ready := f.one(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 1, $4, 1000, 10, 'sha', 'ready', $4) RETURNING id`, f.Org, f.Site, dev, f.at.Add(-day))
	for i, status := range []string{"ready", "deleting"} { // birinchisi retention bilan deleting ga o‘tadi
		f.exec(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
			VALUES ($1, $2, $3, $4, $5, 1000, 10, 'sha', $6, $5)`, f.Org, f.Site, dev, 2+i, f.at.Add(-8*day), status)
	}
	f.exec(`INSERT INTO lesson_files (organization_id, site_id, lesson_id, kind, name, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 'material', 'a', 1, 'sha', 'ready', $4)`, f.Org, f.Site, lesson, f.at.Add(-31*day))
	out := logs(t)
	eq(t, "hech narsa o‘chmadi", f.tick(f.at).Purged, 0)
	eq(t, "yozuvlar", f.count(`SELECT 1 FROM lesson_recordings`), 3)
	eq(t, "deleting", f.count(`SELECT 1 FROM lesson_recordings WHERE status = 'deleting'`), 2)
	eq(t, "fayl qatori", f.count(`SELECT 1 FROM lesson_files`), 1)
	eq(t, "belgi yozilmadi", exists(archive, arch.Sentinel) || exists(files, arch.Sentinel), false)
	eq(t, "yozuvlar ogohlantirishi bir marta", strings.Count(out.String(), "recordings: "+archive), 1)
	eq(t, "fayllar ogohlantirishi bir marta", strings.Count(out.String(), "lesson files: "+files), 1)
	eq(t, "qayta urinish shovqini yo‘q", strings.Contains(out.String(), "will be retried"), false)
	// Egasi hajmni tasdiqlaydi (belgi): hozirgi xatti-harakat.
	writeFile(t, archive, arch.Sentinel)
	writeFile(t, files, arch.Sentinel)
	eq(t, "belgi bilan", f.tick(f.at.Add(time.Minute)).Purged, 2+1)
	eq(t, "tirik yozuv", f.one(`SELECT id FROM lesson_recordings`), ready)
	eq(t, "fayl qatori o‘chdi", f.count(`SELECT 1 FROM lesson_files`), 0)
}

// Yangi o‘rnatishda (qatorlar yo‘q) belgi yoziladi; keyin papka bo‘sh qolsa ham ishoniladi.
func TestMaintenanceFreshArchiveGetsSentinel(t *testing.T) {
	f := newMaintenance(t)
	archive := t.TempDir()
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	f.tick(f.at)
	eq(t, "belgi", exists(archive, arch.Sentinel), true)
}

// Dars fayllari: o‘chirish xatosi qolgan fayllarni to‘xtatmaydi, xatolar birlashtiriladi, qatorlar o‘chgan hisoblanadi.
func TestMaintenanceFilesContinuePastUnlinkErrors(t *testing.T) {
	f := newMaintenance(t)
	files := t.TempDir()
	writeFile(t, files, arch.Sentinel)
	f.m.Files = &lessonfiles.Store{Dir: files, RetentionDays: 30}
	lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
	var ids []string
	for range 3 {
		ids = append(ids, f.one(`INSERT INTO lesson_files (organization_id, site_id, lesson_id, kind, name, size, sha256, status, created_at)
			VALUES ($1, $2, $3, 'material', 'a', 1, 'sha', 'ready', $4) RETURNING id`, f.Org, f.Site, lesson, f.at.Add(-31*24*time.Hour)))
	}
	// Birinchisi bo‘sh bo‘lmagan katalog (o‘chirib bo‘lmaydi), qolganlari oddiy fayl.
	if err := os.MkdirAll(filepath.Join(files, ids[0], "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, files, ids[1])
	writeFile(t, files, ids[2])
	f.at = f.at.Add(time.Minute)
	n, err := f.m.Files.Purge(t.Context(), f.DB, f.at)
	if err == nil || n != 3 {
		t.Fatalf("n=%d err=%v", n, err)
	}
	eq(t, "ikkinchi fayl", exists(files, ids[1]) || exists(files, ids[2]), false)
	eq(t, "qatorlar", f.count(`SELECT 1 FROM lesson_files`), 0)
}

// Yozuv hajmi va muddatini faqat shu tozalash ushlaydi: dars fayllaridagi xato uni to‘xtatmaydi, xato esa qaytariladi.
func TestMaintenancePurgesRecordingsWhenLessonFilesFail(t *testing.T) {
	f := newMaintenance(t)
	files, archive := t.TempDir(), t.TempDir()
	writeFile(t, files, arch.Sentinel)
	f.m.Files = &lessonfiles.Store{Dir: files, RetentionDays: 30}
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	old := f.at.Add(-31 * 24 * time.Hour)
	stuck := f.one(`INSERT INTO lesson_files (organization_id, site_id, lesson_id, kind, name, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 'material', 'a', 1, 'sha', 'ready', $4) RETURNING id`, f.Org, f.Site, f.Lesson(t, f.Room, f.Teacher, f.at), old)
	if err := os.MkdirAll(filepath.Join(files, stuck, "x"), 0o700); err != nil { // bo‘sh bo‘lmagan katalog o‘chmaydi
		t.Fatal(err)
	}
	video := f.one(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 1, $4, 1000, 10, 'sha', 'ready', $4) RETURNING id`, f.Org, f.Site, f.Device(t, f.Room, &f.at), old)
	writeFile(t, archive, video)
	if _, err := f.m.Tick(t.Context(), f.at); err == nil {
		t.Fatal("dars fayllari xatosi yo‘qoldi")
	}
	eq(t, "eski yozuv o‘chdi", exists(archive, video), false)
}

// Arxiv papkasidagi simvolik havola va fayl bo‘lmagan yozuvlar reconcile'da e‘tiborga olinmaydi, havola nishoniga tegilmaydi.
func TestMaintenanceReconcileIgnoresSymlinksAndDirectories(t *testing.T) {
	f := newMaintenance(t)
	archive, outside := t.TempDir(), t.TempDir()
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	target := f.one(`SELECT gen_random_uuid()::text`)
	writeFile(t, outside, target)
	age(t, outside, target, f.at.Add(-30*24*time.Hour))
	link, dir := f.one(`SELECT gen_random_uuid()::text`), f.one(`SELECT gen_random_uuid()::text`)
	if err := os.Symlink(filepath.Join(outside, target), filepath.Join(archive, link)); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(archive, dir), 0o700); err != nil {
		t.Fatal(err)
	}
	eq(t, "tegilmadi", f.tick(f.at).Purged, 0)
	eq(t, "nishon", exists(outside, target), true)
	_, err := os.Lstat(filepath.Join(archive, link))
	eq(t, "havola", err == nil, true)
	eq(t, "katalog", exists(archive, dir), true)
}

// Mid-tick ustma-ustlik (qulf ulanishi uzilgach eski tick pool'da davom etadi, yangi ega ishga tushadi): ikki tick bir
// vaqtda bir xil ishni qilsa ham har oqibat bir marta yoziladi (shartli UPDATE va qator qulflari).
func TestConcurrentTicksAreIdempotent(t *testing.T) {
	for round := range 5 {
		t.Run(fmt.Sprint(round), func(t *testing.T) {
			f := newMaintenance(t)
			f.m.Media = &media.Service{DB: f.DB, Now: f.clock, Config: &media.Config{URL: "http://livekit.internal:7880", APIKey: "k", APISecret: strings.Repeat("s", 32)}, Rooms: &fakeRooms{}}
			ends := f.at.Add(time.Minute)
			late := ends.Add(time.Hour)
			a, b := f.Device(t, f.Room, &late), f.Device(t, f.Room, &late)
			lesson := f.Lesson(t, f.Room, f.Teacher, f.at)
			other := f.Lesson(t, f.OtherRoom, f.OtherRoomTeacher, f.at)
			f.exec(`UPDATE lessons SET show_id = gen_random_uuid(), show_seen_at = $2 WHERE id = $1`, other, f.at.Add(-time.Minute))
			f.command(lesson, ends, map[string]string{a: "pending", b: "sent"})
			f.exec(`INSERT INTO remote_sessions (organization_id, site_id, room_id, device_id, actor_user_id, mode, status, opened_at, expires_at)
				VALUES ($1, $2, $3, $4, $5, 'view', 'active', $6, $7) `, f.Org, f.Site, f.Room, a, f.Teacher, f.at, ends)
			action := f.one(`INSERT INTO account_actions (organization_id, type, accounts, scope, site_ids, requested_by, created_at, expires_at)
				VALUES ($1, 'demote', '["ali"]', '{}', '[]', $2, $3, $4) RETURNING id`, f.Org, f.Admin, f.at, ends)
			f.exec(`INSERT INTO account_action_targets (action_id, device_id, organization_id, site_id, status, updated_at) VALUES ($1, $2, $3, $4, 'pending', $5)`, action, a, f.Org, f.Site, f.at)
			f.exec(`INSERT INTO app_block_suspensions (organization_id, site_id, scope, created_by, created_at, ends_at) VALUES ($1, $2, '{}', $3, $4, $5)`, f.Org, f.Site, f.Admin, f.at, ends)
			hub := f.one(`INSERT INTO campus_hubs (organization_id, name, public_key, created_by) VALUES ($1, 'Markaz', '\x01', $2) RETURNING id`, f.Org, f.Admin)
			f.exec(`INSERT INTO campus_actions (organization_id, hub_id, kind, payload, requested_by, created_at, expires_at, status, updated_at)
				VALUES ($1, $2, 'power', '{}', $3, $4, $5, 'pending', $4)`, f.Org, hub, f.Admin, f.at, ends)
			pkg := f.one(`INSERT INTO software_packages (organization_id, name, version, file_name, size, sha256, created_by, created_at)
				VALUES ($1, 'p', '1', 'p.msi', 1, 'sha', $2, $3) RETURNING id`, f.Org, f.Admin, f.at)
			rollout := f.one(`INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
				VALUES ($1, $2, 'install', '{}', '[]', 1, 'running', $3, $4, $4) RETURNING id`, f.Org, pkg, f.Admin, f.at)
			released := f.at.Add(-25 * time.Hour)
			f.exec(`INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, released_at, updated_at) VALUES ($1, $2, $3, $4, 0, 'pending', $5, $6)`, rollout, a, f.Org, f.Site, released, f.at)
			f.exec(`INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, updated_at) VALUES ($1, $2, $3, $4, 1, 'queued', $5)`, rollout, b, f.Org, f.Site, f.at)
			f.exec(`UPDATE lessons SET show_id = gen_random_uuid(), show_seen_at = $2 WHERE id = $1`, lesson, f.at)

			// Dars ham tugaydi (muddati) va ikkala nusxa bir vaqtda ishlaydi.
			f.exec(`UPDATE lessons SET scheduled_end_at = $2 WHERE id = $1`, lesson, ends)
			second := &Maintenance{DB: f.DB, Now: f.clock, Lessons: f.m.Lessons, Media: f.m.Media}
			f.at = ends
			var wg sync.WaitGroup
			errs := make([]error, 2)
			for i, m := range []*Maintenance{f.m, second} {
				wg.Go(func() { _, errs[i] = m.Tick(t.Context(), ends) })
			}
			wg.Wait()
			for _, err := range errs {
				if err != nil {
					t.Fatal(err)
				}
			}
			for action, want := range map[string]int{
				"lesson.end": 1, "remote_session.close": 1, "account.result": 1, "policy.app_block_expired": 1,
				"campus.action_expired": 1, "software.result": 1, "software.pause": 1,
			} {
				eq(t, action, f.count(`SELECT 1 FROM audit_events WHERE action = $1`, action), want)
			}
			eq(t, "command.target_updated", f.count(`SELECT 1 FROM events WHERE type = 'command.target_updated'`), 2)
			eq(t, "lesson.ended", f.count(`SELECT 1 FROM events WHERE type = 'lesson.ended'`), 1)
			eq(t, "remote_session.closed", f.count(`SELECT 1 FROM events WHERE type = 'remote_session.closed'`), 1)
			// media.close: tugagan dars ko‘rsatuvi (EndLesson) va yangilanmagan ko‘rsatuv (ExpireShows), har biri bir marta.
			eq(t, "media.close", f.count(`SELECT 1 FROM outbox WHERE topic = 'media.close'`), 2)
			eq(t, "remote.revoke", f.count(`SELECT 1 FROM outbox WHERE topic = 'remote.revoke'`), 1)
			eq(t, "qayta yuklash", f.count(`SELECT 1 FROM power_actions`), 1)
		})
	}
}

// release software.test.ts "old NetSchool releases": bazada paket qatori va diskda uning fayli; har keyingisi oldingisidan yangi.
func (f *mfixture) release(dir string, n int, over map[string]any) (id, sha string) {
	f.t.Helper()
	v := map[string]any{"org": f.Org, "by": f.Admin, "format": "nsu", "os": "windows", "arch": "amd64", "retired": nil}
	for k, x := range over {
		v[k] = x
	}
	sha = fmt.Sprintf("%064x", n)
	if s, ok := v["sha"]; ok {
		sha = s.(string)
	}
	id = f.one(`INSERT INTO software_packages (organization_id, name, version, file_name, size, sha256, os, arch, format, created_by, created_at, retired_at)
		VALUES ($1, 'NetSchool', $2, 'n.nsu', 1, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, v["org"], fmt.Sprintf("0.9.%d", n), sha, v["os"], v["arch"],
		v["format"], v["by"], f.at.Add(-90*24*time.Hour+time.Duration(n)*time.Hour), v["retired"])
	writeFile(f.t, dir, sha+".msi")
	return id, sha
}

func present(dir string, shas []string) string {
	var out []string
	for _, sha := range shas {
		out = append(out, fmt.Sprint(exists(dir, sha+".msi")))
	}
	return strings.Join(out, " ")
}

func TestMaintenanceKeepsTenReleases(t *testing.T) {
	f := newMaintenance(t)
	dir, start := t.TempDir(), f.at
	f.m.PackagesDir = dir
	var others, old, kept []string
	add := func(to *[]string, n int, over map[string]any) string {
		id, sha := f.release(dir, n, over)
		*to = append(*to, sha)
		return id
	}
	// Boshqa dasturlar 10 tadan oshsa ham, ro‘yxatdan olingan bo‘lsa ham joyida qoladi.
	add(&others, 1, map[string]any{"format": "msi", "arch": nil, "retired": start.Add(-30 * 24 * time.Hour)})
	for n := 2; n <= 12; n++ {
		add(&others, n, map[string]any{"format": "msi", "arch": nil})
	}
	add(&others, 13, map[string]any{"os": "linux"})
	add(&others, 14, map[string]any{"arch": "arm64"})
	first := add(&old, 15, nil)
	add(&old, 16, nil)
	for n := 17; n <= 26; n++ {
		add(&kept, n, nil)
	}
	f.tick(start)
	eq(t, "ro‘yxatdan chiqdi", f.one(`SELECT string_agg(sha256, ' ' ORDER BY sha256) FROM software_packages WHERE retired_at = $1`, start), strings.Join(old, " "))
	eq(t, "audit", f.one(`SELECT (actor_user_id IS NULL)::text || details::text FROM audit_events WHERE action = 'software.package_retire' AND target_id = $1`, first),
		`true{"name": "NetSchool", "reason": "old", "version": "0.9.15"}`)
	// Shu paytda yaratilayotgan amal hali ko‘rinmasligi mumkin: fayl bir kun turadi.
	f.tick(start.Add(24*time.Hour - time.Millisecond))
	eq(t, "bir kun turadi", present(dir, old), "true true")
	eq(t, "o‘chdi", f.tick(start.Add(24*time.Hour+time.Minute)).Purged, 2)
	eq(t, "eski fayllar", present(dir, old), "false false")
	eq(t, "qolganlari", present(dir, append(others, kept...)), strings.TrimSpace(strings.Repeat("true ", 24)))
	eq(t, "takror", f.tick(start.Add(24*time.Hour+2*time.Minute)).Purged, 0)
	eq(t, "audit takrorlanmaydi", f.count(`SELECT 1 FROM audit_events WHERE action = 'software.package_retire'`), 2)
	eq(t, "tarix qoladi", f.count(`SELECT 1 FROM software_packages`), 26)
}

func TestMaintenanceKeepsListedReleasesBeforeRemovedOnes(t *testing.T) {
	f := newMaintenance(t)
	dir := t.TempDir()
	f.m.PackagesDir = dir
	var listed, removed []string
	for n := 1; n <= 11; n++ {
		if n <= 6 {
			_, sha := f.release(dir, n, nil)
			listed = append(listed, sha)
			continue
		}
		_, sha := f.release(dir, n, map[string]any{"retired": f.at.Add(-30 * 24 * time.Hour)})
		removed = append(removed, sha)
	}
	f.tick(f.at)
	eq(t, "ro‘yxatda", f.count(`SELECT 1 FROM software_packages WHERE retired_at IS NULL`), 6)
	eq(t, "ro‘yxatdagilar", present(dir, listed), "true true true true true true")
	eq(t, "olib tashlanganlar", present(dir, removed), "false true true true true")
}

// 0040 migratsiyasigacha yuklangan relizlarda arch yo‘q; ular Windows x64 edi.
func TestMaintenanceCountsReleasesWithoutArch(t *testing.T) {
	f := newMaintenance(t)
	dir := t.TempDir()
	f.m.PackagesDir = dir
	before := map[string]any{"arch": nil, "retired": f.at.Add(-30 * 24 * time.Hour)}
	_, again := f.release(dir, 1, before)
	_, old := f.release(dir, 2, before)
	_, listedOld := f.release(dir, 3, map[string]any{"arch": nil})
	for n := 4; n <= 12; n++ {
		f.release(dir, n, nil)
	}
	f.release(dir, 13, map[string]any{"sha": again})
	f.tick(f.at)
	eq(t, "ro‘yxatdan chiqdi", f.one(`SELECT string_agg(sha256, ' ') FROM software_packages WHERE retired_at = $1`, f.at), listedOld)
	eq(t, "fayllar", present(dir, []string{again, old, listedOld}), "true false true")
}

func TestMaintenanceKeepsReleaseFilesInUse(t *testing.T) {
	f := newMaintenance(t)
	dir, long := t.TempDir(), f.at.Add(-30*24*time.Hour)
	f.m.PackagesDir = dir
	var ids, old []string
	for n := 1; n <= 5; n++ {
		id, sha := f.release(dir, n, map[string]any{"retired": long})
		ids, old = append(ids, id), append(old, sha)
	}
	for n := 6; n <= 15; n++ {
		f.release(dir, n, nil)
	}
	device := f.Device(t, f.Room, nil)
	action := func(pkg, status, target string) {
		id := f.one(`INSERT INTO software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
			VALUES ($1, $2, 'update', '{}', '[]', 1, $3, $4, $5, $5) RETURNING id`, f.Org, pkg, status, f.Admin, long)
		f.exec(`INSERT INTO software_action_targets (action_id, device_id, organization_id, site_id, batch, status, updated_at)
			VALUES ($1, $2, $3, $4, 0, $5, $6)`, id, device, f.Org, f.Site, target, long)
	}
	action(ids[0], "completed", "pending")
	action(ids[1], "paused", "queued")
	hub := f.one(`INSERT INTO campus_hubs (organization_id, name, public_key, created_by) VALUES ($1, 'k', '\x01', $2) RETURNING id`, f.Org, f.Admin)
	send := func(sha, status string, created time.Time) {
		f.exec(`INSERT INTO campus_actions (organization_id, hub_id, kind, payload, requested_by, created_at, expires_at, status, updated_at)
			VALUES ($1, $2, 'software', jsonb_build_object('package', jsonb_build_object('sha256', $3::text)), $4, $5, $7, $6, $5)`, f.Org, hub, sha, f.Admin, created, status, f.at.Add(24*time.Hour))
	}
	send(old[2], "delivered", long)
	send(old[3], "done", f.at.Add(-24*time.Hour+2*time.Minute))
	// Boshqa tashkilot katalogidagi ayni fayl.
	org := f.one(`INSERT INTO organizations (name) VALUES ('Maktab 2') RETURNING id`)
	stranger := f.one(`INSERT INTO users (organization_id, username, display_name, password_hash) VALUES ($1, 'x', 'x', 'x') RETURNING id`, org)
	f.release(dir, 5, map[string]any{"org": org, "by": stranger, "sha": old[4]})
	eq(t, "hammasi band", f.tick(f.at).Purged, 0)
	eq(t, "fayllar", present(dir, old), "true true true true true")

	f.exec(`UPDATE software_action_targets SET status = 'done'`)
	f.exec(`UPDATE software_actions SET status = 'completed'`)
	f.exec(`UPDATE campus_actions SET status = 'done'`)
	f.exec(`DELETE FROM software_packages WHERE organization_id = $1`, org)
	eq(t, "bo‘shadi", f.tick(f.at.Add(3*time.Minute)).Purged, 5)
	eq(t, "fayllar", present(dir, old), "false false false false false")
}

// O‘chmagan fayl keyingi o‘tishda qayta uriniladi, qolganlarini va yozuvlar tozalashini to‘xtatmaydi.
func TestMaintenanceRetriesStuckReleaseFile(t *testing.T) {
	f := newMaintenance(t)
	dir, archive := t.TempDir(), t.TempDir()
	f.m.PackagesDir = dir
	f.m.Recordings = &recordings.Store{Dir: archive, RetentionDays: 7, QuotaBytes: 1 << 40}
	var old []string
	for n := 1; n <= 12; n++ {
		var over map[string]any
		if n <= 2 {
			over = map[string]any{"retired": f.at.Add(-30 * 24 * time.Hour)}
		}
		_, sha := f.release(dir, n, over)
		old = append(old, sha)
	}
	recording := f.one(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, 1, $4, 1000, 10, 'sha', 'ready', $4) RETURNING id`, f.Org, f.Site, f.Device(t, f.Room, &f.at), f.at.Add(-8*24*time.Hour))
	writeFile(t, archive, recording)
	stuck := filepath.Join(dir, old[0]+".msi")
	os.Remove(stuck)
	if err := os.MkdirAll(filepath.Join(stuck, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.Tick(t.Context(), f.at); err == nil {
		t.Fatal("xato qaytishi kerak edi")
	}
	eq(t, "qolgani o‘chdi", present(dir, old[:2]), "true false")
	eq(t, "yozuv ham", exists(archive, recording), false)
	os.RemoveAll(stuck)
	writeFile(t, dir, old[0]+".msi")
	eq(t, "qayta urinish", f.tick(f.at.Add(time.Minute)).Purged, 1)
	eq(t, "fayl", present(dir, old[:1]), "false")
}
