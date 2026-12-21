package eventsapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

type fixture struct {
	*testdb.Classroom
	rooms  *events.Rooms
	mux    http.Handler
	lesson string
}

func setup(t *testing.T, poll time.Duration) *fixture {
	t.Helper()
	c := testdb.NewClassroom(t)
	f := &fixture{Classroom: c, rooms: &events.Rooms{}}
	at := time.Date(2026, 12, 1, 9, 15, 0, 123_000_000, time.UTC)
	f.Device(t, c.Room, &at)
	f.lesson = c.Lesson(t, c.Room, c.Teacher, at)
	for _, user := range []struct{ name, id string }{{"teacher", c.Teacher}, {"other", c.OtherRoomTeacher}, {"admin", c.Admin}} {
		if _, err := c.DB.Exec(`INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at)
			VALUES ($1, sha256(convert_to($2, 'UTF8')), now(), now() + interval '1 hour')`, user.id, user.name+"-token"); err != nil {
			t.Fatal(err)
		}
	}
	f.mux = httpx.Mux(c.DB, "", Routes(Deps{DB: c.DB, Rooms: f.rooms, Poll: poll}), nil)
	return f
}

func (f *fixture) get(query, user string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "/api/v1/events?"+query, nil)
	r.Header.Set("Cookie", "__Host-ns_sid="+user+"-token")
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, r)
	return w
}

func (f *fixture) event(t *testing.T, room, lesson, typ, data string) {
	t.Helper()
	if _, err := f.DB.Exec(`INSERT INTO events (organization_id, site_id, room_id, lesson_id, type, data, at)
		VALUES ($1, $2, $3, NULLIF($4, '')::uuid, $5, $6::jsonb, '2026-12-01T09:15:00.123456Z')`, f.Org, f.Site, room, lesson, typ, data); err != nil {
		t.Fatal(err)
	}
}

func TestSnapshotThenCursor(t *testing.T) {
	f := setup(t, time.Hour)
	f.event(t, f.OtherRoom, "", "lesson.started", `{}`)
	// jsonb kalitlarni (avval uzunlik, so‘ng alifbo) tartiblaydi; JS esa shu tartibda qayta yozadi.
	f.event(t, f.Room, f.lesson, "command.created", `{"commandId": "c1", "a": 1, "long_key": [1.50, "<&>"]}`)

	snap := f.get("roomId="+f.Room, "teacher")
	var top map[string]json.RawMessage
	if snap.Code != 200 || json.Unmarshal(snap.Body.Bytes(), &top) != nil || string(top["resync"]) != "true" || string(top["events"]) != "[]" {
		t.Fatalf("snapshot: %d %s", snap.Code, snap.Body)
	}
	if !strings.HasPrefix(snap.Body.String(), `{"cursor":"2","resync":true,"snapshot":{"lesson":{"id":"`+f.lesson+`"`) ||
		!strings.Contains(snap.Body.String(), `"commands":[],"remoteSessions":[],"helpRequests":[]},"events":[]}`) {
		t.Fatalf("snapshot baytlari: %s", snap.Body)
	}

	// Xona oqimi faqat o‘z xonasining voqealarini beradi; cursor oxirgi voqeaning seq’i. `007` JS Number() kabi `7`.
	got := f.get("roomId="+f.Room+"&after=0", "teacher").Body.String()
	want := `{"cursor":"2","resync":false,"events":[{"seq":"2","type":"command.created","at":"2026-12-01T09:15:00.123Z","lessonId":"` + f.lesson +
		`","data":{"a":1,"long_key":[1.5,"<&>"],"commandId":"c1"}}]}`
	if got != want {
		t.Fatalf("voqealar:\n got  %s\n want %s", got, want)
	}
	if got := f.get("roomId="+f.Room+"&after=002", "teacher").Body.String(); got != `{"cursor":"2","resync":false,"events":[]}` {
		t.Fatalf("bo‘sh sahifa: %s", got)
	}
}

func TestPurgedCursorResyncs(t *testing.T) {
	f := setup(t, time.Hour)
	f.event(t, f.Room, f.lesson, "command.created", `{}`)
	f.event(t, f.Room, f.lesson, "command.created", `{}`)
	f.event(t, f.Room, f.lesson, "command.created", `{}`)
	f.DB.Exec(`DELETE FROM events WHERE seq <= 2`)
	if body := f.get("roomId="+f.Room+"&after=0", "teacher").Body.String(); !strings.Contains(body, `"resync":true`) {
		t.Fatalf("tozalangan cursor: %s", body)
	}
	if body := f.get("roomId="+f.Room+"&after=2", "teacher").Body.String(); !strings.Contains(body, `"resync":false`) {
		t.Fatalf("tozalashdan oldingi emas: %s", body)
	}
	f.DB.Exec(`DELETE FROM events`)
	if body := f.get("roomId="+f.Room+"&after=1", "teacher").Body.String(); !strings.Contains(body, `"resync":true`) {
		t.Fatalf("bo‘sh jadvalda cursor>0: %s", body)
	}
	if body := f.get("roomId="+f.Room+"&after=0", "teacher").Body.String(); !strings.Contains(body, `"resync":false`) {
		t.Fatalf("bo‘sh jadvalda cursor=0: %s", body)
	}
}

func TestDenialsAreAuditedAndValidated(t *testing.T) {
	f := setup(t, time.Hour)
	for _, query := range []string{"roomId=" + f.OtherRoom, "roomId=not-a-uuid"} {
		if w := f.get(query, "teacher"); w.Code != 403 || !strings.Contains(w.Body.String(), `"scope_denied"`) {
			t.Fatalf("%s: %d %s", query, w.Code, w.Body)
		}
	}
	var n int
	f.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE action = 'lesson.read' AND result = 'denied' AND target_type = 'room'`).Scan(&n)
	if n != 2 {
		t.Fatalf("rad etish auditi: %d", n)
	}
	for _, query := range []string{"", "roomId=" + f.Room + "&after=x", "roomId=" + f.Room + "&wait=26"} {
		if w := f.get(query, "teacher"); w.Code != 400 {
			t.Fatalf("%q: %d", query, w.Code)
		}
	}
	if w := f.get("roomId="+f.OtherRoom, "admin"); w.Code != 200 {
		t.Fatalf("admin: %d", w.Code)
	}
}

// Kutish ishora yoki voqea bilan tugaydi; obuna birinchi o‘qishdan oldin ochiladi.
func TestLongPollWakesOnNotifyAndPollsAsFallback(t *testing.T) {
	f := setup(t, time.Hour) // Poll o‘chirilgan: faqat ishora uyg‘otadi
	done := make(chan string, 1)
	go func() { done <- f.get("roomId="+f.Room+"&after=0&wait=10", "teacher").Body.String() }()
	time.Sleep(300 * time.Millisecond)
	f.event(t, f.Room, f.lesson, "command.created", `{"commandId": "c1"}`)
	select {
	case <-done:
		t.Fatal("ishorasiz kutish tugadi")
	case <-time.After(300 * time.Millisecond):
	}
	f.rooms.Wake(f.Room)
	select {
	case body := <-done:
		if !strings.Contains(body, `"type":"command.created"`) {
			t.Fatalf("uyg‘ongandan keyin: %s", body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("ishora kutuvchini uyg‘otmadi")
	}

	// Ishora yo‘q (Nest ishchisi): Poll oralig‘ida qayta o‘qiladi.
	f = setup(t, 100*time.Millisecond)
	go func() { done <- f.get("roomId="+f.Room+"&after=0&wait=10", "teacher").Body.String() }()
	time.Sleep(300 * time.Millisecond)
	f.event(t, f.Room, f.lesson, "command.created", `{}`)
	select {
	case body := <-done:
		if !strings.Contains(body, `"command.created"`) {
			t.Fatalf("poll: %s", body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("poll voqeani ko‘rmadi")
	}

	// Voqea kelmasa wait tugagach bo‘sh javob.
	start := time.Now()
	body := f.get("roomId="+f.OtherRoom+"&after=0&wait=1", "admin").Body.String()
	if !strings.Contains(body, `"events":[]`) || time.Since(start) < 900*time.Millisecond {
		t.Fatalf("wait=1: %s (%v)", body, time.Since(start))
	}
}
