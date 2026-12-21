// Package eventsapi `GET /events` long-poll (apps/api/src/modules/events/events.controller.ts va events.service.ts).
// Yozish tomoni (voqea jurnali) `events` paketida; bu paket lessons, commands, remotesessions va helprequests ko‘rinishlariga
// tayanadi, ular esa `events` ni import qiladi, shuning uchun alohida paket (Nest’da ham EventsApiModule alohida).
package eventsapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/helprequests"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

const (
	page             = 500
	snapshotCommands = 50
	maxWaitSeconds   = 25
)

// Deps `GET /events` bog‘liqliklari. Rooms nil bo‘lsa kutish faqat Poll yoki `wait` tugashini kutadi.
// Poll: kutish paytida bazani shu oraliqda qayta o‘qiydi. `notify.rooms` ni Nest ishchisi bajarsa (HUB_WORKERS_OWNER=nest)
// PostgreSQL ishorasi chiqmaydi; bu oraliq o‘sha holatda ham voqealar kechikmasligini ta’minlaydi. 0 — 1 s.
type Deps struct {
	DB    *sql.DB
	Rooms *events.Rooms
	Poll  time.Duration
}

// Routes events.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &service{db: d.DB, rooms: d.Rooms, poll: d.Poll, lessons: &lessons.Service{DB: d.DB}}
	if s.rooms == nil {
		s.rooms = &events.Rooms{}
	}
	if s.poll == 0 {
		s.poll = time.Second
	}
	return []httpx.Route{{Method: "GET", Pattern: "/api/v1/events", Handle: s.handle}}
}

type service struct {
	db      *sql.DB
	rooms   *events.Rooms
	poll    time.Duration
	lessons *lessons.Service
}

var afterRE = regexp.MustCompile(`^\d{1,18}$`)

// query `querySchema`: roomId (matn), after (1–18 raqam, Number()), wait (0–25 butun, standart 0). Takroriy kalit Express’da massiv.
func query(raw string) (roomID string, after *float64, wait int, ok bool) {
	q := httpx.ParseQuery(raw)
	if len(q["roomId"]) != 1 || len(q["after"]) > 1 {
		return "", nil, 0, false
	}
	roomID = q["roomId"][0]
	if v := q["after"]; len(v) == 1 {
		if !afterRE.MatchString(v[0]) {
			return "", nil, 0, false
		}
		f, _ := strconv.ParseFloat(v[0], 64)
		after = &f
	}
	if values := q["wait"]; len(values) > 1 {
		return "", nil, 0, false
	} else if len(values) == 1 {
		f, valid := httpx.JSNumber(values[0])
		if !valid || f != math.Trunc(f) || f < 0 || f > maxWaitSeconds {
			return "", nil, 0, false
		}
		wait = int(f)
	}
	return roomID, after, wait, true
}

func (s *service) handle(c *httpx.Ctx) {
	roomID, after, wait, ok := query(c.R.URL.RawQuery)
	if !ok {
		httpx.Respond(c, httpx.Validation)
		return
	}
	// Mijoz uzilsa kutish to‘xtaydi; boshqa ish (ruxsat auditi) uzilishdan qat’i nazar tugaydi.
	work, cancel := httpx.Work(c)
	defer cancel()
	room, err := s.room(work, c, roomID)
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	// Obuna birinchi o‘qishdan oldin: oradagi commit ishorasi yo‘qolmaydi. Kutish paytida DB ulanishi ushlanmaydi.
	var woken <-chan struct{}
	if after != nil && wait > 0 {
		var off func()
		woken, off = s.rooms.Subscribe(room)
		defer off()
		rc := http.NewResponseController(c.W)
		// Hubning 10 soniyalik o‘qish/yozish muddatlari long-poll’ni kesmasin: shu so‘rov uchun kutishdan keyinga suriladi.
		deadline := time.Now().Add(time.Duration(wait)*time.Second + 10*time.Second)
		rc.SetReadDeadline(deadline)
		rc.SetWriteDeadline(deadline)
	}
	var out *response
	if after == nil {
		out, err = s.snapshot(work, room)
	} else if out, err = s.since(work, room, *after); err == nil && !out.Resync && len(out.Events) == 0 && wait > 0 {
		out, err = s.wait(c.R.Context(), work, room, *after, wait, woken)
	}
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	httpx.SendJSON(c.W, c.R, http.StatusOK, out)
}

// wait yangi voqea yoki `wait` soniya tugaguncha kutadi, so‘ng bir marta qayta o‘qiydi.
func (s *service) wait(client, work context.Context, room string, after float64, wait int, woken <-chan struct{}) (*response, error) {
	deadline := time.NewTimer(time.Duration(wait) * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(s.poll)
	defer tick.Stop()
	for {
		select {
		case <-woken:
		case <-tick.C:
		case <-deadline.C:
			return s.since(work, room, after)
		case <-client.Done():
			return s.since(work, room, after) // Nest kutishdan keyin baribir o‘qiydi; javob yetmaydi
		}
		out, err := s.since(work, room, after)
		if err != nil || out.Resync || len(out.Events) > 0 {
			return out, err
		}
	}
}

// room xona topilmasa, begona yoki ID yaroqsiz bo‘lsa audit qilingan 403; so‘ng `lesson.read`.
func (s *service) room(ctx context.Context, c *httpx.Ctx, roomID string) (string, error) {
	var id, orgID, siteID string
	err := sql.ErrNoRows
	if httpx.IsUUID(roomID) {
		err = s.db.QueryRowContext(ctx, `SELECT id, organization_id, site_id FROM rooms WHERE id = $1 AND organization_id = $2`,
			roomID, c.Actor.OrganizationID).Scan(&id, &orgID, &siteID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return "", access.Deny(ctx, s.db, c.Actor, c.CorrelationID, "lesson.read", audit.Target{TargetType: "room", TargetID: roomID}, nil)
	}
	if err != nil {
		return "", err
	}
	return id, access.Require(ctx, s.db, c.Actor, c.CorrelationID, "lesson.read",
		access.Target{OrganizationID: orgID, SiteID: &siteID, RoomID: id}, audit.Target{TargetType: "room", TargetID: id})
}

// Event `EventsResponse['events'][number]`; data jsonb matni JS obyektidek qayta yig‘iladi (kalit tartibi jsonb’dagidek).
type Event struct {
	Seq      string          `json:"seq"`
	Type     string          `json:"type"`
	At       httpx.Time      `json:"at"`
	LessonID *string         `json:"lessonId"`
	Data     json.RawMessage `json:"data"`
}

type snapshotBody struct {
	Lesson         *lessons.Lesson          `json:"lesson"`
	Commands       []*commands.Command      `json:"commands"`
	RemoteSessions []remotesessions.Session `json:"remoteSessions"`
	HelpRequests   []helprequests.Request   `json:"helpRequests"`
}

// response maydon tartibi Nest obyektidagidek; snapshot faqat resync’da.
type response struct {
	Cursor   string        `json:"cursor"`
	Resync   bool          `json:"resync"`
	Snapshot *snapshotBody `json:"snapshot,omitempty"`
	Events   []Event       `json:"events"`
}

// since cursor’dan keyingi voqealar; saqlash muddati o‘tgan cursor snapshot talab qiladi.
func (s *service) since(ctx context.Context, room string, after float64) (*response, error) {
	cursor := strconv.FormatFloat(after, 'f', -1, 64)
	rows, err := s.db.QueryContext(ctx, `SELECT seq::text, type, at, lesson_id, data::text FROM events WHERE room_id = $1 AND seq > $2::bigint
		ORDER BY seq LIMIT $3`, room, cursor, page)
	if err != nil {
		return nil, err
	}
	evs := []Event{}
	for rows.Next() {
		var e Event
		var at time.Time
		var data string
		if err := rows.Scan(&e.Seq, &e.Type, &at, &e.LessonID, &data); err != nil {
			rows.Close()
			return nil, err
		}
		v, err := jsonord.Parse([]byte(data))
		if err != nil {
			rows.Close()
			return nil, err
		}
		if e.Data, err = jsonord.Marshal(v); err != nil {
			rows.Close()
			return nil, err
		}
		e.At = httpx.Time(at)
		evs = append(evs, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Kutish yoki sahifani o‘qish paytida ham eski voqealar tozalanishi mumkin.
	purged, err := s.purgedPast(ctx, after)
	if err != nil {
		return nil, err
	}
	if purged {
		return s.snapshot(ctx, room)
	}
	if n := len(evs); n > 0 {
		cursor = evs[n-1].Seq
	}
	return &response{Cursor: cursor, Events: evs}, nil
}

// purgedPast seq global, tozalash vaqt bo‘yicha global: qolgan eng kichik seq’dan oldingi cursor voqea yo‘qotgan bo‘lishi mumkin.
func (s *service) purgedPast(ctx context.Context, after float64) (bool, error) {
	var oldest sql.NullFloat64
	if err := s.db.QueryRowContext(ctx, `SELECT min(seq)::float8 FROM events`).Scan(&oldest); err != nil {
		return false, err
	}
	if !oldest.Valid {
		return after > 0, nil
	}
	return after < oldest.Float64-1, nil
}

// snapshot cursor snapshot’dan oldin olinadi: oraliqdagi voqea takrorlanishi mumkin, lekin yo‘qolmaydi.
func (s *service) snapshot(ctx context.Context, room string) (*response, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Boshqa xonada kattaroq seq oldin commit bo‘lishi mumkin: avval shu xona yozuvchilarini kutamiz.
	if err := events.LockRooms(ctx, tx, room); err != nil {
		return nil, err
	}
	var cursor string
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(max(seq), 0)::text FROM events`).Scan(&cursor); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	snap := &snapshotBody{Commands: []*commands.Command{}, RemoteSessions: []remotesessions.Session{}, HelpRequests: []helprequests.Request{}}
	lesson, err := s.lessons.ActiveOfRoom(ctx, room)
	if err != nil {
		return nil, err
	}
	if lesson != nil {
		snap.Lesson = lesson
		if snap.Commands, err = commands.Recent(ctx, s.db, lesson.ID, snapshotCommands); err != nil {
			return nil, err
		}
		if snap.RemoteSessions, err = remotesessions.OpenOfLesson(ctx, s.db, lesson.ID); err != nil {
			return nil, err
		}
		if snap.HelpRequests, err = helprequests.OpenOfLesson(ctx, s.db, lesson.ID); err != nil {
			return nil, err
		}
	}
	return &response{Cursor: cursor, Resync: true, Snapshot: snap, Events: []Event{}}, nil
}
