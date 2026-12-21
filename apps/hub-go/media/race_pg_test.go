package media

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
)

// Ko‘rsatuvni boshlash va darsni tugatish bir vaqtda (20 tur, uch tartib: tugash ushlab turadi, ko‘rsatuv ushlab turadi,
// ushlamasdan). Tugash doim 200; ko‘rsatuv 200 yoki 409 `lesson_ended`. Qaysi holatda ham media xonasi yetim qolmaydi:
// har yaratilgan xona uchun aniq bitta `media.close` bor, 409 da dars qatorida ko‘rsatuv izi yo‘q.
func TestShowStartRacesEnd(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	ender := &lessons.Service{DB: f.DB, Now: func() time.Time { return f.now }}
	var shown, refused int
	for i := range 20 {
		room := f.NewRoom(t, fmt.Sprintf("poyga-%d", i), f.Teacher)
		f.Device(t, room, nil)
		lesson := f.Lesson(t, room, f.Teacher, clock)
		actor := &access.Actor{UserID: f.Teacher, OrganizationID: f.Org, RoomIDs: []string{room},
			Assignments: []access.Assignment{{Role: "teacher", OrganizationID: f.Org, SiteID: &f.Site}}}
		f.rooms.created = nil
		f.svc.Hook, ender.Hook = nil, nil
		hold := func(point string) func(string) {
			var first atomic.Bool
			return func(p string) {
				if p == point && first.CompareAndSwap(false, true) {
					time.Sleep(40 * time.Millisecond)
				}
			}
		}
		switch i % 3 {
		case 0:
			// Tugash lock’ni ushlab turadi; ko‘rsatuv unga yetib kelguncha biroz kechiktiriladi.
			ender.Hook = hold("lesson-ended")
			f.svc.Hook = func(p string) {
				if p == "show-starting" {
					time.Sleep(15 * time.Millisecond)
				}
			}
		case 1:
			f.svc.Hook = hold("show-updated")
		}
		var (
			wg      sync.WaitGroup
			gate    = make(chan struct{})
			started *StartedShow
			showErr error
			endErr  error
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-gate
			started, showErr = f.svc.Start(ctx, actor, fmt.Sprintf("race-show-%d", i), lesson, nil)
		}()
		go func() {
			defer wg.Done()
			<-gate
			_, _, endErr = ender.End(ctx, actor, fmt.Sprintf("race-end-%d", i), lesson, fmt.Sprintf("race-end-%02d-0001", i), nil)
		}()
		close(gate)
		wg.Wait()
		if endErr != nil {
			t.Fatalf("tur %d: end: %v", i, endErr)
		}
		if n := f.count(t, `SELECT count(*) FROM lessons WHERE id = $1 AND status = 'ended'`, lesson); n != 1 {
			t.Fatalf("tur %d: dars tugamadi", i)
		}
		if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.end' AND result = 'succeeded' AND target_id = $1`, lesson); n != 1 {
			t.Fatalf("tur %d: end audit: %d", i, n)
		}
		closes := func(name string) int {
			return f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'media.close' AND payload = jsonb_build_object('roomName', $1::text)`, name)
		}
		switch {
		case showErr == nil:
			shown++
			// Ko‘rsatuv oldin kommit bo‘ldi: tugash uning xonasini yopishni navbatga qo‘ydi.
			if len(f.rooms.created) != 1 || f.rooms.created[0] != started.ShowID || closes(started.ShowID) != 1 {
				t.Fatalf("tur %d: xona %v, media.close %d", i, f.rooms.created, closes(started.ShowID))
			}
			if n := f.count(t, `SELECT count(*) FROM lessons WHERE id = $1 AND show_id = $2`, lesson, started.ShowID); n != 1 {
				t.Fatalf("tur %d: dars ko‘rsatuvni saqlamadi", i)
			}
			if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.show_start' AND target_id = $1`, lesson); n != 1 {
				t.Fatalf("tur %d: show_start audit: %d", i, n)
			}
		default:
			refused++
			if c, r := code(showErr); c != "conflict" || r != "lesson_ended" {
				t.Fatalf("tur %d: ko‘rsatuv: %v", i, showErr)
			}
			// Yaratilgan xona (bo‘lsa) yetim qolmasligi uchun yopiladi; darsda ko‘rsatuv izi yo‘q.
			for _, name := range f.rooms.created {
				if closes(name) != 1 {
					t.Fatalf("tur %d: yetim xona %s: media.close %d", i, name, closes(name))
				}
			}
			if n := f.count(t, `SELECT count(*) FROM lessons WHERE id = $1 AND show_id IS NULL AND show_device_id IS NULL AND show_seen_at IS NULL`, lesson); n != 1 {
				t.Fatalf("tur %d: dars ko‘rsatuv izini saqladi", i)
			}
			if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.show_start' AND target_id = $1`, lesson); n != 0 {
				t.Fatalf("tur %d: yutqazgan ko‘rsatuv audit yozdi", i)
			}
		}
	}
	t.Logf("ko‘rsatuv 200: %d, 409: %d", shown, refused)
	if shown == 0 || refused == 0 {
		t.Fatalf("poyga ikkala natijani ham bermadi: %d / %d", shown, refused)
	}
}

func TestWSSOrigin(t *testing.T) {
	f := newFixture(t)
	for origin, want := range map[string]string{"https://hub:8443": "wss://hub:8443", "http://x/https:y": "http://x/https:y", "": ""} {
		f.svc.PublicOrigin = origin
		got, err := f.svc.access("u", "watch", watchGrant{Room: "r"})
		if err != nil || got.URL != want {
			t.Errorf("%q: %q %v", origin, got.URL, err)
		}
	}
}
