package workers

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
)

// countingRooms DeleteRoom chaqiruvlarini sanaydi (ikki nusxa ham shu yerga murojaat qiladi).
type countingRooms struct {
	mu      sync.Mutex
	deleted map[string]int
}

func (r *countingRooms) CreateRoom(context.Context, string, int, time.Time) error { return nil }
func (r *countingRooms) DeleteRoom(_ context.Context, name string, _ time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.deleted[name]++
	return nil
}

// Review Focus 1: bir bazada ikki nusxa (har birida outbox va maintenance) ishlasa ham har ishchini bitta nusxa yuritadi:
// dars bir marta tugaydi (bitta `lesson.end` audit), outbox qatori bir marta bajariladi, media xonasi bir marta o‘chadi.
// Ega o‘lsa ikkinchi nusxa davom etadi.
func TestTwoInstancesRunEachWorkerOnce(t *testing.T) {
	c := testdb.NewClassroom(t)
	rooms := &countingRooms{deleted: map[string]int{}}
	started := time.Now().UTC().Add(-3 * time.Hour)
	var lessonIDs []string
	for i := range 6 {
		room := c.NewRoom(t, fmt.Sprintf("poyga-%d", i), c.Teacher)
		lessonIDs = append(lessonIDs, c.Lesson(t, room, c.Teacher, started))
	}
	// Har bir dars uchun ko‘rsatuv: tugaganda `media.close` outbox’ga tushadi va bir marta bajariladi.
	for _, id := range lessonIDs {
		if _, err := c.DB.Exec(`UPDATE lessons SET show_id = gen_random_uuid(), show_seen_at = $2 WHERE id = $1`, id, started); err != nil {
			t.Fatal(err)
		}
	}
	var holders = func(name string) (pids []int) {
		rows, err := c.DB.QueryContext(t.Context(), `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
			AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
			AND objid::bigint = (hashtext('netschool.worker.' || $1)::bigint & 4294967295)`, name)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		for rows.Next() {
			var pid int
			rows.Scan(&pid)
			pids = append(pids, pid)
		}
		return pids
	}
	type instance struct {
		cancel context.CancelFunc
		wg     sync.WaitGroup
	}
	start := func() *instance {
		ctx, cancel := context.WithCancel(t.Context())
		in := &instance{cancel: cancel}
		m := &Maintenance{DB: c.DB, Lessons: &lessons.Service{DB: c.DB}, Every: 20 * time.Millisecond}
		o := NewOutbox(c.DB, rooms)
		in.wg.Go(func() { m.Run(ctx) })
		in.wg.Go(func() { o.Run(ctx) })
		return in
	}
	first, second := start(), start()
	// Ishchilar bazani ushlab turadi: testdb tozalashidan (LIFO) oldin to‘xtatiladi.
	t.Cleanup(func() {
		first.cancel()
		second.cancel()
		first.wg.Wait()
		second.wg.Wait()
	})
	wait := func(what string, ok func() bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for !ok() {
			if time.Now().After(deadline) {
				t.Fatal(what)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	count := func(query string) (n int) {
		if err := c.DB.QueryRow(query).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	wait("darslar tugamadi", func() bool { return count(`SELECT count(*) FROM lessons WHERE status = 'ended'`) == len(lessonIDs) })
	wait("media.close bajarilmadi", func() bool {
		return count(`SELECT count(*) FROM outbox WHERE topic = 'media.close' AND processed_at IS NOT NULL`) == len(lessonIDs)
	})
	time.Sleep(300 * time.Millisecond) // ortiqcha ikkinchi bajarish bo‘lsa shu vaqtda ko‘rinadi
	if n := count(`SELECT count(*) FROM audit_events WHERE action = 'lesson.end'`); n != len(lessonIDs) {
		t.Fatalf("lesson.end auditlari %d, kutilgan %d", n, len(lessonIDs))
	}
	if n := count(`SELECT count(*) FROM events WHERE type = 'lesson.ended'`); n != len(lessonIDs) {
		t.Fatalf("lesson.ended voqealari %d", n)
	}
	if n := count(`SELECT count(*) FROM outbox WHERE topic = 'media.close' AND attempts <> 1`); n != 0 {
		t.Fatalf("media.close qatorlari bir martadan ko‘p olingan: %d", n)
	}
	rooms.mu.Lock()
	for room, n := range rooms.deleted {
		if n != 1 {
			t.Fatalf("xona %s %d marta o‘chirildi", room, n)
		}
	}
	if len(rooms.deleted) != len(lessonIDs) {
		t.Fatalf("o‘chirilgan xonalar: %d", len(rooms.deleted))
	}
	rooms.mu.Unlock()
	for _, name := range []string{"maintenance", "outbox"} {
		if pids := holders(name); len(pids) != 1 {
			t.Fatalf("%s qulfi egalari: %v", name, pids)
		}
	}

	// Ega o‘ldi: qulfni boshqa nusxa oladi va yangi ish bajariladi.
	owner := holders("maintenance")[0]
	var terminated bool
	if err := c.DB.QueryRow(`SELECT pg_terminate_backend($1, 5000)`, owner).Scan(&terminated); err != nil || !terminated {
		t.Fatalf("ega uzilmadi: %v", err)
	}
	room := c.NewRoom(t, "keyin", c.Teacher)
	late := c.Lesson(t, room, c.Teacher, started)
	wait("ega o‘lgach dars tugamadi", func() bool {
		return count(fmt.Sprintf(`SELECT count(*) FROM lessons WHERE id = '%s' AND status = 'ended'`, late)) == 1
	})
	if n := count(`SELECT count(*) FROM audit_events WHERE action = 'lesson.end'`); n != len(lessonIDs)+1 {
		t.Fatalf("lesson.end auditlari %d", n)
	}
}
