package eventsapi

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/lib/pq"
)

type fixture struct {
	*testdb.Classroom
	rooms  *events.Rooms
	mux    http.Handler
	lesson string
}

func setup(t *testing.T) *fixture {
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
	f.mux = httpx.Mux(c.DB, "", Routes(Deps{DB: c.DB, Rooms: f.rooms}), nil)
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
	f := setup(t)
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
	f := setup(t)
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
	f := setup(t)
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

// Kutish ishora yoki markaziy so‘rovchi bilan tugaydi; obuna birinchi o‘qishdan oldin ochiladi.
func TestLongPollWakesOnNotifyAndPollsAsFallback(t *testing.T) {
	f := setup(t) // so‘rovchi yo‘q: faqat ishora uyg‘otadi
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

	// Ishora yo‘q (Nest ishchisi): so‘rovchi voqeani ko‘rib kutuvchini uyg‘otadi.
	f = setup(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go Poll(ctx, f.DB, f.rooms, 100*time.Millisecond)
	go func() { done <- f.get("roomId="+f.Room+"&after=0&wait=10", "teacher").Body.String() }()
	time.Sleep(400 * time.Millisecond)
	f.event(t, f.Room, f.lesson, "command.created", `{}`)
	select {
	case body := <-done:
		if !strings.Contains(body, `"command.created"`) {
			t.Fatalf("poll: %s", body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("so‘rovchi voqeani ko‘rmadi")
	}

	// Voqea kelmasa wait tugagach bo‘sh javob.
	start := time.Now()
	body := f.get("roomId="+f.OtherRoom+"&after=0&wait=1", "admin").Body.String()
	if !strings.Contains(body, `"events":[]`) || time.Since(start) < 900*time.Millisecond {
		t.Fatalf("wait=1: %s (%v)", body, time.Since(start))
	}
}

// pq ustidagi hisoblagich: har so‘rov (Query/Exec) bitta.
type countingConnector struct {
	driver.Connector
	n *atomic.Int64
}

func (c countingConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &countingConn{conn, c.n}, nil
}

type countingConn struct {
	driver.Conn
	n *atomic.Int64
}

func (c *countingConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	c.n.Add(1)
	return c.Conn.(driver.QueryerContext).QueryContext(ctx, q, args)
}

func (c *countingConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	c.n.Add(1)
	return c.Conn.(driver.ExecerContext).ExecContext(ctx, q, args)
}

func (c *countingConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	return c.Conn.(driver.ConnBeginTx).BeginTx(ctx, opts)
}

func (c *countingConn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	return c.Conn.(driver.ConnPrepareContext).PrepareContext(ctx, q)
}

// Bir necha yuz kutuvchi bor xonada kutish paytidagi so‘rovlar soni kutuvchilar soniga emas, faqat oraliqlar soniga bog‘liq
// (har oraliqda bitta so‘rov), 16 ulanishli hovuzda ham; voqea hammasini uyg‘otadi.
func TestPollQueryCountIsIndependentOfWaiters(t *testing.T) {
	f := setup(t)
	var queries atomic.Int64
	pool := sql.OpenDB(countingConnector{connector(t, testdb.URL(t, f.DB)), &queries})
	pool.SetMaxOpenConns(16)
	defer pool.Close()
	f.mux = httpx.Mux(pool, "", Routes(Deps{DB: pool, Rooms: f.rooms}), nil)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	const waiters = 300
	go Poll(ctx, pool, f.rooms, 100*time.Millisecond)

	bodies := make(chan string, waiters)
	for range waiters {
		go func() { bodies <- f.get("roomId="+f.Room+"&after=0&wait=20", "teacher").Body.String() }()
	}
	// Hamma kutuvchi kutishga o'tgach (birinchi kuzatuvdagi bir martalik uyg'otish ham tugashi uchun yana 2 s).
	deadline := time.Now().Add(30 * time.Second)
	for f.rooms.Count(f.Room) < waiters {
		if time.Now().After(deadline) {
			t.Fatalf("%d kutuvchidan %d tasi kutishga o‘tdi", waiters, f.rooms.Count(f.Room))
		}
		time.Sleep(50 * time.Millisecond)
	}
	time.Sleep(2 * time.Second)
	queries.Store(0)
	time.Sleep(time.Second) // 10 oraliq
	idle := queries.Load()
	if idle < 8 || idle > 13 {
		t.Fatalf("1 s (10 oraliq) da %d so‘rov, %d kutuvchi bilan ham 8–13 kutilgan edi", idle, waiters)
	}
	f.event(t, f.Room, f.lesson, "command.created", `{}`)
	for range waiters {
		select {
		case body := <-bodies:
			if !strings.Contains(body, `"type":"command.created"`) {
				t.Fatalf("kutuvchi voqeani olmadi: %s", body)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("kutuvchilar uyg‘onmadi")
		}
	}
}

func connector(t *testing.T, url string) driver.Connector {
	t.Helper()
	c, err := pq.NewConnector(url)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// seq raqami 10 ga yetganda ham voqealar raqam bo‘yicha tartiblanadi (`SELECT seq::text … ORDER BY seq` matn bo‘yicha tartiblardi).
func TestEventsAreOrderedNumericallyPastTen(t *testing.T) {
	f := setup(t)
	for range 12 {
		f.event(t, f.Room, f.lesson, "command.created", `{}`)
	}
	body := f.get("roomId="+f.Room+"&after=5", "teacher").Body.String()
	var page struct {
		Cursor string
		Events []struct{ Seq string }
	}
	if err := json.Unmarshal([]byte(body), &page); err != nil || len(page.Events) != 7 {
		t.Fatalf("%v %s", err, body)
	}
	for i, e := range page.Events {
		if want := strconv.Itoa(6 + i); e.Seq != want {
			t.Fatalf("#%d seq %s, kutilgan %s", i, e.Seq, want)
		}
	}
	if page.Cursor != "12" {
		t.Fatalf("cursor %s", page.Cursor)
	}
}
