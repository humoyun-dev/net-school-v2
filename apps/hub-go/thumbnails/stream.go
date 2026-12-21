package thumbnails

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/session"
)

// viewer o‘qituvchi (yoki admin) oqimi. Dars oqimi faqat shu dars kadrini oladi; xona oqimi (admin) xonadagi qurilmalarning
// istalgan kadrini va a’zolarni «kuzatilmoqda» qiladi (darssiz qurilmalar rasm yuboradi).
type viewer struct {
	ws       *websocket.Conn
	lessonID string // dars oqimi
	roomID   string // xona oqimi
	token    string
	alive    atomic.Bool
	// out sekin klientda to‘lgan bufer o‘rnida: yozilmagan baytlar StreamMaxBuffer dan oshsa kadr tashlanadi (latest-frame).
	out    chan []byte
	queued atomic.Int64
	done   chan struct{}

	mu       sync.Mutex
	members  map[string]bool
	release  func()
	lastSent map[string]time.Time
	pending  map[string]*time.Timer
	dropped  bool
}

func (v *viewer) isRoom() bool { return v.roomID != "" }

func (h *Hub) lessonStream(c *httpx.Ctx) { h.stream(c, false) }
func (h *Hub) roomStream(c *httpx.Ctx)   { h.stream(c, true) }

// stream ikkala oqim uchun umumiy. Rad etishlar xom holat qatori, tartib Nest’dagidek: 403 Origin (CSWSH), 401 sessiya,
// 403 parol almashtirish, audit qilingan 403 doira, 409 dars faol emas.
func (h *Hub) stream(c *httpx.Ctx, room bool) {
	r, w := c.R, c.W
	if r.Method != http.MethodGet || !websocket.IsWebSocketUpgrade(r) {
		httpx.Fail(w, r, "not_found", "", "")
		return
	}
	// Brauzer WS’da CORS yo‘q: Origin aynan panel origin’i bo‘lishi shart.
	// Node takroriy sarlavhalarni ", " bilan qo‘shadi (httpx sameOrigin kabi).
	if origin := strings.Join(r.Header.Values("Origin"), ", "); origin == "" || origin != h.publicOrigin {
		httpx.Refuse(w, http.StatusForbidden)
		return
	}
	ctx, cancel := httpx.Work(c)
	defer cancel()
	token := httpx.SessionToken(r.Header)
	s, err := session.LoadSession(ctx, h.db, token)
	switch {
	case err != nil:
		h.fail(c, err)
		return
	case s == nil:
		httpx.Refuse(w, http.StatusUnauthorized)
		return
	case s.User.MustChangePassword:
		httpx.Refuse(w, http.StatusForbidden)
		return
	}
	actor := httpx.ActorOf(s)
	// Express emas, Node `new URL(req.url).pathname`: parametr foiz-kodlanmagan xom qiymat.
	parts := strings.Split(r.URL.EscapedPath(), "/")
	id := parts[len(parts)-3]
	v := &viewer{ws: nil, token: token, out: make(chan []byte, 256), done: make(chan struct{}),
		lastSent: map[string]time.Time{}, pending: map[string]*time.Timer{}}
	if room {
		v.roomID, err = h.authorizeRoom(ctx, c, actor, id)
	} else {
		v.lessonID, err = h.authorizeLesson(ctx, c, actor, id)
	}
	switch {
	case errors.Is(err, access.ErrDenied):
		httpx.Refuse(w, http.StatusForbidden)
		return
	case errors.Is(err, errNotActive):
		httpx.Refuse(w, http.StatusConflict)
		return
	case err != nil:
		h.fail(c, err)
		return
	}
	if v.members, err = h.membersOf(ctx, v); err != nil {
		h.fail(c, err)
		return
	}
	cancel()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, HandshakeTimeout: 5 * time.Second}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	v.ws = ws
	h.serveViewer(v)
}

func (h *Hub) fail(c *httpx.Ctx, err error) {
	logf(c, "thumbnail stream: %v", err)
	httpx.Refuse(c.W, http.StatusInternalServerError)
}

var errNotActive = errors.New("thumbnails: lesson is not active")

// authorizeRoom xona topilmasa yoki ruxsat bo‘lmasa audit qilingan rad etish (mavjudlik oshkor bo‘lmasin). Qaytgan qiymat xona ID’si.
// ownerUserId yo‘q: xona oqimi darsga bog‘liq emas, amalda faqat school_admin.
func (h *Hub) authorizeRoom(ctx context.Context, c *httpx.Ctx, a *access.Actor, roomID string) (string, error) {
	var orgID, siteID, id string
	err := sql.ErrNoRows
	if httpx.IsUUID(roomID) {
		err = h.db.QueryRowContext(ctx, `SELECT id, organization_id, site_id FROM rooms WHERE id = $1 AND organization_id = $2`,
			roomID, a.OrganizationID).Scan(&id, &orgID, &siteID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return "", access.Deny(ctx, h.db, a, c.CorrelationID, "remote.view", audit.Target{TargetType: "room", TargetID: roomID}, nil)
	}
	if err != nil {
		return "", err
	}
	return id, access.Require(ctx, h.db, a, c.CorrelationID, "remote.view", access.Target{OrganizationID: orgID, SiteID: &siteID, RoomID: id},
		audit.Target{TargetType: "room", TargetID: id})
}

func (h *Hub) authorizeLesson(ctx context.Context, c *httpx.Ctx, a *access.Actor, lessonID string) (string, error) {
	l, err := h.lesson(ctx, a.OrganizationID, lessonID)
	if err != nil {
		return "", err
	}
	if l == nil {
		return "", access.Deny(ctx, h.db, a, c.CorrelationID, "remote.view", audit.Target{TargetType: "lesson", TargetID: lessonID}, nil)
	}
	if err := access.Require(ctx, h.db, a, c.CorrelationID, "remote.view", l.target(), audit.Target{TargetType: "lesson", TargetID: l.id}); err != nil {
		return "", err
	}
	if l.status != "active" {
		return "", errNotActive
	}
	return l.id, nil
}

// membersOf dars oqimi: darsning bo‘shatilmagan a’zolari; xona oqimi: xonadagi (retire qilinmagan) qurilmalar.
func (h *Hub) membersOf(ctx context.Context, v *viewer) (map[string]bool, error) {
	query, arg := `SELECT device_id FROM lesson_devices WHERE lesson_id = $1 AND released_at IS NULL`, v.lessonID
	if v.isRoom() {
		query, arg = `SELECT id FROM devices WHERE room_id = $1 AND retired_at IS NULL`, v.roomID
	}
	rows, err := h.db.QueryContext(ctx, query, arg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

func (h *Hub) serveViewer(v *viewer) {
	v.alive.Store(true)
	h.mu.Lock()
	h.viewers[v] = struct{}{}
	h.mu.Unlock()
	v.ws.SetReadLimit(1024)
	v.ws.SetPongHandler(func(string) error { v.alive.Store(true); return nil })
	defer h.drop(v)
	go func() { // yagona yozuvchi: kadrlar ko‘p ingest goroutine’laridan keladi
		for {
			select {
			case msg := <-v.out:
				v.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				err := v.ws.WriteMessage(websocket.BinaryMessage, msg)
				v.queued.Add(-int64(len(msg)))
				if err != nil {
					v.ws.Close() // o‘qish halqasi tugaydi
					return
				}
			case <-v.done:
				return
			}
		}
	}()
	v.mu.Lock()
	if v.isRoom() {
		v.release = h.Watch.Watch(keys(v.members))
	}
	members := keys(v.members)
	v.mu.Unlock()
	if v.isRoom() {
		h.persistWatch(members)
	}
	off := h.Store.OnFrame(func(deviceID, lessonID string) { h.onFrame(v, deviceID, lessonID) })
	defer off()
	// Ulanganda mavjud oxirgi kadrlar darhol.
	for _, id := range members {
		h.deliver(v, id)
	}
	for {
		if _, _, err := v.ws.ReadMessage(); err != nil {
			return
		}
		closeWith(v.ws, websocket.CloseUnsupportedData, "server push only")
	}
}

func keys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func (h *Hub) onFrame(v *viewer, deviceID, lessonID string) {
	v.mu.Lock()
	member := v.members[deviceID]
	v.mu.Unlock()
	if member && (v.isRoom() || v.lessonID == lessonID) {
		h.deliver(v, deviceID)
	}
}

// deliver interval ichida kelgan kadr tashlanmaydi: interval tugaganda o‘sha paytdagi eng oxirgi kadr yuboriladi.
func (h *Hub) deliver(v *viewer, deviceID string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.dropped || v.pending[deviceID] != nil {
		return
	}
	if last, ok := v.lastSent[deviceID]; ok {
		if wait := last.Add(IntervalMS * time.Millisecond).Sub(h.now()); wait > 0 {
			v.pending[deviceID] = time.AfterFunc(wait, func() {
				v.mu.Lock()
				delete(v.pending, deviceID)
				v.mu.Unlock()
				h.deliver(v, deviceID)
			})
			return
		}
	}
	frame, ok := h.Store.Latest(deviceID, v.lessonID, v.isRoom())
	if ok && v.push(deviceID, frame.JPEG) {
		v.lastSent[deviceID] = h.now()
	}
}

// push binary xabar: 16 bayt qurilma UUID + JPEG. Sekin klientda (bufer to‘lgan) kadr tashlanadi, false qaytadi.
func (v *viewer) push(deviceID string, jpeg []byte) bool {
	if v.queued.Load() > StreamMaxBuffer {
		return false
	}
	id, err := hex.DecodeString(strings.ReplaceAll(deviceID, "-", ""))
	if err != nil {
		return false
	}
	msg := append(id, jpeg...)
	select {
	case v.out <- msg:
		v.queued.Add(int64(len(msg)))
		return true
	default:
		return false
	}
}

// closeViewer kuzatuv darhol bo‘shatiladi: yopilish tasdig‘ini kutib qurilmalar ortiqcha rasm yubormasin.
func (h *Hub) closeViewer(v *viewer, code int, reason string) {
	h.unwatch(v)
	closeWith(v.ws, code, reason)
}

// unwatch xona oqimi kuzatuvini bo‘shatadi; shu shlyuzda boshqa oqim kuzatmayotgan qurilmalarning umumiy qatori o‘chiriladi.
func (h *Hub) unwatch(v *viewer) {
	v.mu.Lock()
	release := v.release
	v.release = nil
	members := keys(v.members)
	v.mu.Unlock()
	if release != nil {
		release()
		h.clearWatch(members)
	}
}

func (h *Hub) drop(v *viewer) {
	v.mu.Lock()
	if v.dropped {
		v.mu.Unlock()
		return
	}
	v.dropped = true
	for _, t := range v.pending {
		t.Stop()
	}
	clear(v.pending)
	v.mu.Unlock()
	h.unwatch(v)
	h.mu.Lock()
	delete(h.viewers, v)
	h.mu.Unlock()
	close(v.done)
	v.ws.Close()
}

// recheck sessiya, ruxsat va dars holati qayta tekshiriladi; a’zolar yangilanadi.
func (h *Hub) recheck(ctx context.Context) {
	h.mu.Lock()
	all := make([]*viewer, 0, len(h.viewers))
	for v := range h.viewers {
		all = append(all, v)
	}
	h.mu.Unlock()
	for _, v := range all {
		if err := h.recheckOne(ctx, v); err != nil {
			log.Printf("thumbnail stream recheck: %v", err)
		}
	}
}

func (h *Hub) recheckOne(ctx context.Context, v *viewer) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	s, err := session.LoadSession(ctx, h.db, v.token)
	if err != nil {
		return err
	}
	var actor *access.Actor
	if s != nil {
		actor = httpx.ActorOf(s)
	}
	if v.isRoom() {
		var orgID, siteID string
		err := h.db.QueryRowContext(ctx, `SELECT organization_id, site_id FROM rooms WHERE id = $1`, v.roomID).Scan(&orgID, &siteID)
		if errors.Is(err, sql.ErrNoRows) || err == nil && (actor == nil ||
			!access.Authorize(*actor, "remote.view", access.Target{OrganizationID: orgID, SiteID: &siteID, RoomID: v.roomID})) {
			h.closeViewer(v, 4401, "unauthorized")
			return nil
		}
		if err != nil {
			return err
		}
		members, err := h.membersOf(ctx, v)
		if err != nil {
			return err
		}
		// Yangi a’zolar kuzatuvga avval olinadi, eskisi keyin qo‘yiladi: hisoblagich orada nolga tushmaydi.
		release := h.Watch.Watch(keys(members))
		v.mu.Lock()
		if v.dropped || v.release == nil { // await paytida viewer yopilgan: yangi kuzatuv hech kimga tegishli bo‘lmay qoladi
			v.mu.Unlock()
			release()
			return nil
		}
		old, before := v.release, keys(v.members)
		v.release, v.members = release, members
		v.mu.Unlock()
		old()
		// Umumiy kuzatuv uzaytiriladi; xonadan chiqqan qurilmalar (boshqa oqim kuzatmasa) o‘chiriladi.
		h.persistWatch(keys(members))
		h.clearWatch(before)
		return nil
	}
	l, err := h.lessonByID(ctx, v.lessonID)
	if err != nil {
		return err
	}
	switch {
	case actor == nil || l == nil || !access.Authorize(*actor, "remote.view", l.target()):
		closeWith(v.ws, 4401, "unauthorized")
	case l.status != "active":
		closeWith(v.ws, 4410, "lesson_ended")
	default:
		members, err := h.membersOf(ctx, v)
		if err != nil {
			return err
		}
		v.mu.Lock()
		v.members = members
		v.mu.Unlock()
	}
	return nil
}

func (h *Hub) lessonByID(ctx context.Context, id string) (*lessonRow, error) {
	var l lessonRow
	err := h.db.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, teacher_user_id, status FROM lessons WHERE id = $1`, id).
		Scan(&l.id, &l.organizationID, &l.siteID, &l.roomID, &l.teacherID, &l.status)
	return orNil(&l, err)
}
