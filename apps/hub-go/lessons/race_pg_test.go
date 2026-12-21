package lessons

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/lib/pq"
)

const raceRounds = 20

// holdFirst birinchi kelgan tranzaksiyani point’da ushlab turadi: ikkinchisi shu vaqt ichida ochilgan tranzaksiyada
// birinchisining kommitini kutadi (unique indeks yoki qator lock’i), ya’ni ikkala tranzaksiya haqiqatan ham parallel.
func holdFirst(point string, hold time.Duration) (hook func(string)) {
	var first atomic.Bool
	return func(p string) {
		if p == point && first.CompareAndSwap(false, true) {
			time.Sleep(hold)
		}
	}
}

type outcome struct {
	status int
	err    error
}

// race hamma funksiyani bir vaqtda (to‘siq bilan) ishga tushiradi.
func race(fns ...func() outcome) []outcome {
	out := make([]outcome, len(fns))
	gate := make(chan struct{})
	var wg sync.WaitGroup
	for i, fn := range fns {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-gate
			out[i] = fn()
		}()
	}
	close(gate)
	wg.Wait()
	return out
}

func (o outcome) busy() bool {
	code, msg := code(o.err)
	return code == "conflict" && msg == "Room already has an active lesson"
}

// room bir xonali yangi sinf: o‘qituvchi va hamkasb a’zo, ikkita qurilma.
func (f *fixture) raceRoom(t *testing.T, i int) (room string, a, b *access.Actor, devices []string) {
	room = f.NewRoom(t, fmt.Sprintf("poyga-%d", i), f.Teacher, f.Peer)
	for range 2 {
		devices = append(devices, f.Device(t, room, nil))
	}
	return room, f.actor(f.Teacher, "teacher", &f.Site, room), f.actor(f.Peer, "teacher", &f.Site, room), devices
}

// Ikki o‘qituvchi bir xonani turli kalit bilan bir vaqtda boshlaydi: bitta 201, bitta 409; yutqazgandan hech qanday iz,
// kaliti ham saqlanmaydi (dars tugagach o‘sha kalit bilan qayta urinish eski 409 ni emas, yangi darsni beradi).
func TestStartRace(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	for i := range raceRounds {
		room, a, b, devices := f.raceRoom(t, i)
		f.svc.Hook = nil
		if i%2 == 0 {
			f.svc.Hook = holdFirst("lesson-inserted", 40*time.Millisecond)
		}
		keys := []string{fmt.Sprintf("race-a-%02d-0001", i), fmt.Sprintf("race-b-%02d-0001", i)}
		actors := []*access.Actor{a, b}
		start := func(n int) func() outcome {
			return func() outcome {
				status, _, err := f.svc.Start(ctx, actors[n], fmt.Sprintf("race-%d-%d", i, n), room, keys[n], StartInput{})
				return outcome{status, err}
			}
		}
		res := race(start(0), start(1))
		winner, loser := -1, -1
		for n, r := range res {
			switch {
			case r.err == nil && r.status == 201:
				winner = n
			case r.busy():
				loser = n
			default:
				t.Fatalf("tur %d: kutilmagan natija %d %v", i, r.status, r.err)
			}
		}
		if winner < 0 || loser < 0 {
			t.Fatalf("tur %d: g‘olib %d, yutqazgan %d", i, winner, loser)
		}
		var lesson string
		if err := f.DB.QueryRow(`SELECT id FROM lessons WHERE room_id = $1 AND status = 'active'`, room).Scan(&lesson); err != nil {
			t.Fatalf("tur %d: faol dars: %v", i, err)
		}
		for what, query := range map[string]string{
			"darslar":        `SELECT count(*) FROM lessons WHERE room_id = $1`,
			"a’zolar":        `SELECT count(*) FROM lesson_devices ld JOIN devices d ON d.id = ld.device_id WHERE d.room_id = $1`,
			"voqealar":       `SELECT count(*) FROM events WHERE room_id = $1 AND type = 'lesson.started'`,
			"notify.rooms":   `SELECT count(*) FROM outbox WHERE topic = 'notify.rooms' AND payload @> jsonb_build_object('roomIds', jsonb_build_array($1::text))`,
			"notify.devices": `SELECT count(*) FROM outbox WHERE topic = 'notify.devices' AND payload->'deviceIds' ?| (SELECT array_agg(id::text) FROM devices WHERE room_id = $1)`,
			"audit":          `SELECT count(*) FROM audit_events WHERE action = 'lesson.start' AND result = 'succeeded' AND target_id IN (SELECT id::text FROM lessons WHERE room_id = $1)`,
		} {
			want := 1
			if what == "a’zolar" {
				want = len(devices)
			}
			if n := f.count(t, query, room); n != want {
				t.Fatalf("tur %d: %s = %d, kutilgan %d", i, what, n, want)
			}
		}
		if n := f.count(t, `SELECT count(*) FROM lesson_devices WHERE lesson_id <> $1 AND device_id = ANY($2::uuid[])`, lesson, pq.Array(devices)); n != 0 {
			t.Fatalf("tur %d: yutqazgan dars qurilma oldi: %d", i, n)
		}
		if n := f.count(t, `SELECT count(*) FROM idempotency_keys WHERE key = $1`, keys[loser]); n != 0 {
			t.Fatalf("tur %d: yutqazganning kaliti saqlangan", i)
		}
		if n := f.count(t, `SELECT count(*) FROM idempotency_keys WHERE key = $1 AND response_status = 201`, keys[winner]); n != 1 {
			t.Fatalf("tur %d: g‘olibning kaliti: %d", i, n)
		}
		// Dars tugagach yutqazganning kaliti yangi darsni beradi, eski 409 ni emas.
		if _, _, err := f.svc.End(ctx, f.admin(), "race-end", lesson, fmt.Sprintf("race-end-%02d-0001", i), nil); err != nil {
			t.Fatalf("tur %d: end: %v", i, err)
		}
		if status, _, err := f.svc.Start(ctx, actors[loser], "race-retry", room, keys[loser], StartInput{}); err != nil || status != 201 {
			t.Fatalf("tur %d: kalit bilan qayta urinish: %d %v", i, status, err)
		}
	}
}

// Dars tugashi va yangi boshlash bir vaqtda: tugash doim 200; boshlash 201 (tugash oldin kommit bo‘ldi) yoki 409
// (oldin ko‘rdi). 409 da iz qolmaydi va kaliti saqlanmaydi.
func TestStartRacesEnd(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	var started, busy int
	for i := range raceRounds {
		room, a, b, devices := f.raceRoom(t, i)
		first := f.at(t, a, room, i)
		f.svc.Hook = nil
		if i%2 == 0 {
			f.svc.Hook = holdFirst("lesson-ended", 40*time.Millisecond)
		}
		startKey, endKey := fmt.Sprintf("race-s-%02d-0001", i), fmt.Sprintf("race-e-%02d-0001", i)
		res := race(
			func() outcome {
				status, _, err := f.svc.End(ctx, a, "race-end", first, endKey, nil)
				return outcome{status, err}
			},
			func() outcome {
				status, _, err := f.svc.Start(ctx, b, "race-start", room, startKey, StartInput{})
				return outcome{status, err}
			},
		)
		if res[0].err != nil || res[0].status != 200 {
			t.Fatalf("tur %d: end: %d %v", i, res[0].status, res[0].err)
		}
		var active int
		f.DB.QueryRow(`SELECT count(*) FROM lessons WHERE room_id = $1 AND status = 'active'`, room).Scan(&active)
		members := func(lesson string) int {
			return f.count(t, `SELECT count(*) FROM lesson_devices WHERE lesson_id = $1`, lesson)
		}
		switch {
		case res[1].err == nil && res[1].status == 201:
			started++
			// Qurilmalar eski darsdan bo‘shagan va yangisiga o‘tgan.
			if n := f.count(t, `SELECT count(*) FROM lessons WHERE room_id = $1`, room); n != 2 || active != 1 {
				t.Fatalf("tur %d: darslar %d, faol %d", i, n, active)
			}
			if n := f.count(t, `SELECT count(*) FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id WHERE l.room_id = $1 AND l.status = 'active' AND ld.released_at IS NULL`, room); n != len(devices) {
				t.Fatalf("tur %d: yangi dars a’zolari: %d", i, n)
			}
			if n := f.count(t, `SELECT count(*) FROM idempotency_keys WHERE key = $1`, startKey); n != 1 {
				t.Fatalf("tur %d: boshlash kaliti: %d", i, n)
			}
		case res[1].busy():
			busy++
			if n := f.count(t, `SELECT count(*) FROM lessons WHERE room_id = $1`, room); n != 1 || active != 0 {
				t.Fatalf("tur %d: darslar %d, faol %d", i, n, active)
			}
			if members(first) != len(devices) || f.count(t, `SELECT count(*) FROM events WHERE room_id = $1 AND type = 'lesson.started'`, room) != 1 {
				t.Fatalf("tur %d: yutqazgan boshlash iz qoldirdi", i)
			}
			if n := f.count(t, `SELECT count(*) FROM idempotency_keys WHERE key = $1`, startKey); n != 0 {
				t.Fatalf("tur %d: yutqazganning kaliti saqlangan", i)
			}
			if status, _, err := f.svc.Start(ctx, b, "race-retry", room, startKey, StartInput{}); err != nil || status != 201 {
				t.Fatalf("tur %d: kalit bilan qayta urinish: %d %v", i, status, err)
			}
		default:
			t.Fatalf("tur %d: boshlash: %d %v", i, res[1].status, res[1].err)
		}
		if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.end' AND result = 'succeeded' AND target_id = $1`, first); n != 1 {
			t.Fatalf("tur %d: end audit: %d", i, n)
		}
		if n := f.count(t, `SELECT count(*) FROM events WHERE room_id = $1 AND type = 'lesson.ended'`, room); n != 1 {
			t.Fatalf("tur %d: lesson.ended: %d", i, n)
		}
	}
	t.Logf("boshlash 201: %d, 409: %d", started, busy)
	// Hook’li (juft) turlarda tugash lock’i ushlab turadi, shuning uchun hech bo‘lmasa shu yo‘l ham yurgan bo‘lishi kerak.
	if started == 0 {
		t.Fatalf("poyga hech qachon 201 bermadi (409: %d)", busy)
	}
}

// at xonada dars boshlaydi (poyga oldidan), id qaytaradi.
func (f *fixture) at(t *testing.T, a *access.Actor, room string, i int) string {
	t.Helper()
	status, body, err := f.svc.Start(t.Context(), a, "race-first", room, fmt.Sprintf("race-f-%02d-0001", i), StartInput{})
	if err != nil || status != 201 {
		t.Fatalf("birinchi dars: %d %v", status, err)
	}
	return decode(t, body).ID
}
