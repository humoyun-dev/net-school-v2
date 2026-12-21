package thumbnails

import (
	"context"
	"database/sql"
	"log"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/lib/pq"
)

const (
	pingInterval    = 30 * time.Second
	membershipEvery = 5 * time.Second
	closeGrace      = 3 * time.Second
)

// Deps thumbnails yo‘llari uchun bog‘liqliklar. Hub nil bo‘lsa Routes o‘zi yaratadi (sinovlar); ishlab chiqarishda
// cmd/hub bitta Hub yaratib Start/Close qiladi.
type Deps struct {
	DB           *sql.DB
	Now          func() time.Time
	PublicOrigin string
	Hub          *Hub
}

// Hub jarayon xotirasidagi holat: kadrlar do‘koni, kuzatuv hisoblagichi, qurilma soketlari va o‘qituvchi oqimlari.
// shortcut: holat jarayonga xos (Nest ham shunday): bir shlyuzga ulangan qurilma va boshqasiga ulangan o‘qituvchi bir-birini
// ko‘rmaydi, xato bildirilmaydi. Shuning uchun thumbnail yo‘llari ingress’da bitta shlyuzga mahkamlanadi (infra/compose/README.md,
// reja Task 17); nusxalararo uzatish (kadr DB/NOTIFY orqali emas) >1 faol thumbnail shlyuzi kerak bo‘lganda alohida vazifa.
type Hub struct {
	Store        *Store
	Watch        *Watch
	db           *sql.DB
	now          func() time.Time
	publicOrigin string

	mu      sync.Mutex
	ingest  map[string]*ingestConn
	viewers map[*viewer]struct{}
	cancel  context.CancelFunc
	loops   sync.WaitGroup
}

func New(d Deps) *Hub {
	if d.Hub != nil {
		return d.Hub
	}
	now := d.Now
	if now == nil {
		now = time.Now
	}
	return &Hub{Store: &Store{Now: now}, Watch: &Watch{}, db: d.DB, now: now, publicOrigin: d.PublicOrigin,
		ingest: map[string]*ingestConn{}, viewers: map[*viewer]struct{}{}}
}

// Start har 10 s eskirgan kadrlarni tozalaydi, har 30 s soketlarni ping qiladi va oqim sessiyalarini qayta tekshiradi.
func (h *Hub) Start(ctx context.Context) {
	ctx, h.cancel = context.WithCancel(ctx)
	for _, loop := range []struct {
		every time.Duration
		run   func(context.Context)
	}{
		{sweepInterval, func(context.Context) { h.Store.Sweep() }},
		{pingInterval, func(context.Context) { h.ping() }},
		{StreamRecheckMS * time.Millisecond, h.recheck},
	} {
		h.loops.Go(func() {
			ticker := time.NewTicker(loop.every)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					loop.run(ctx)
				}
			}
		})
	}
}

// Close davrlarni to‘xtatadi, hamma soketni uzadi va kadrlarni xotiradan o‘chiradi.
func (h *Hub) Close() {
	if h.cancel != nil {
		h.cancel()
	}
	h.loops.Wait()
	h.mu.Lock()
	var sockets []*websocket.Conn
	for _, c := range h.ingest {
		sockets = append(sockets, c.ws)
	}
	for v := range h.viewers {
		sockets = append(sockets, v.ws)
	}
	h.mu.Unlock()
	for _, ws := range sockets {
		ws.Close()
	}
	h.Store.Clear()
}

// closeWith `ws.close(code, reason)`: yopish kadri yuboriladi, peer javob bermasa ulanish closeGrace dan keyin uziladi.
func closeWith(ws *websocket.Conn, code int, reason string) {
	ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	ws.SetReadDeadline(time.Now().Add(closeGrace))
}

// ping javob bermagan soket uziladi (Nest #ping).
func (h *Hub) ping() {
	h.mu.Lock()
	var dead, live []*websocket.Conn
	for _, c := range h.ingest {
		if c.alive.Swap(false) {
			live = append(live, c.ws)
		} else {
			dead = append(dead, c.ws)
		}
	}
	for v := range h.viewers {
		if v.alive.Swap(false) {
			live = append(live, v.ws)
		} else {
			dead = append(dead, v.ws)
		}
	}
	h.mu.Unlock()
	for _, ws := range dead {
		ws.Close()
	}
	for _, ws := range live {
		ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second))
	}
}

// lessonOf qurilmaning faol darsi: bo‘shatilmagan lesson_devices qatori va `active` dars (heartbeat bilan bir xil qoida).
func (h *Hub) lessonOf(ctx context.Context, deviceID string) (string, bool, error) {
	var lessonID string
	err := h.db.QueryRowContext(ctx, `SELECT ld.lesson_id FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
		WHERE ld.device_id = $1 AND ld.released_at IS NULL AND l.status = 'active'`, deviceID).Scan(&lessonID)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	return lessonID, err == nil, err
}

// scopeOf qabul doirasi: dars bo‘lsa dars, bo‘lmasa kuzatilsa dars tashqarisi (lessonID ""), aks holda ok=false.
func (h *Hub) scopeOf(ctx context.Context, deviceID string) (lessonID string, ok bool, err error) {
	if lessonID, ok, err = h.lessonOf(ctx, deviceID); err != nil || ok {
		return lessonID, ok, err
	}
	return "", h.Watch.IsWatched(deviceID), nil
}

// Routes thumbnails.controller.ts, device-thumbnail.controller.ts va ikkala WS kanali.
func Routes(d Deps) []httpx.Route {
	h := New(d)
	h.db, h.publicOrigin = d.DB, d.PublicOrigin
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/lessons/{lessonId}/devices/{deviceId}/thumbnail", Handle: h.latest},
		{Method: "POST", Pattern: "/api/v1/device/thumbnails", Device: true, Handle: h.post},
		{Method: "GET", Pattern: "/api/v1/device/thumbnails", Device: true, Handle: h.ingestSocket},
		{Method: "GET", Pattern: "/api/v1/lessons/{lessonId}/thumbnails/stream", Public: true, Handle: h.lessonStream},
		{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/thumbnails/stream", Public: true, Handle: h.roomStream},
	}
}

// watchTTL umumiy kuzatuv qatori (thumbnail_watches) muddati: qayta tekshiruv (StreamRecheckMS) ikki marta o‘tkazib yuborilsa
// ham qator qoladi, shlyuz o‘lsa shundan keyin heartbeat yo‘riqnomani to‘xtatadi.
const watchTTL = 2*StreamRecheckMS*time.Millisecond + 15*time.Second

// persistWatch xona oqimi a’zolarini umumiy kuzatuvga yozadi yoki uzaytiradi: heartbeat qaysi shlyuzga kelmasin darssiz qurilmaga
// «rasm yubor» deydi (devices.Presence). Faqat metama’lumot, kadr emas. Qatorlar device_id tartibida qulflanadi (ikki shlyuz
// bir-birini deadlock qilmaydi); xato faqat loglanadi — kuzatuv yordamchi, keyingi qayta tekshiruv tiklaydi.
func (h *Hub) persistWatch(deviceIDs []string) {
	if len(deviceIDs) == 0 {
		return
	}
	ctx, cancel := ctxTimeout()
	defer cancel()
	if _, err := h.db.ExecContext(ctx, `INSERT INTO thumbnail_watches (device_id, organization_id, watched_until)
		SELECT id, organization_id, $2 FROM devices WHERE id = ANY($1::uuid[]) ORDER BY id
		ON CONFLICT (device_id) DO UPDATE SET watched_until = GREATEST(thumbnail_watches.watched_until, EXCLUDED.watched_until)`,
		pq.Array(deviceIDs), h.now().Add(watchTTL)); err != nil {
		log.Printf("thumbnail watch: %v", err)
	}
}

// clearWatch shu shlyuzda endi kuzatilmayotgan qurilmalarning umumiy qatorini o‘chiradi.
// shortcut: boshqa shlyuzdagi oqim ham shu qurilmani kuzatsa, uning qatori keyingi qayta tekshiruvigacha (≤30 s) yo‘q bo‘ladi;
// bir nechta faol oqim shlyuzi kerak bo‘lsa qatorga shlyuz bo‘yicha hisoblagich qo‘shiladi.
func (h *Hub) clearWatch(deviceIDs []string) {
	var gone []string
	for _, id := range deviceIDs {
		if !h.Watch.IsWatched(id) {
			gone = append(gone, id)
		}
	}
	if len(gone) == 0 {
		return
	}
	ctx, cancel := ctxTimeout()
	defer cancel()
	if _, err := h.db.ExecContext(ctx, `DELETE FROM thumbnail_watches WHERE device_id IN
		(SELECT device_id FROM thumbnail_watches WHERE device_id = ANY($1::uuid[]) ORDER BY device_id FOR UPDATE)`, pq.Array(gone)); err != nil {
		log.Printf("thumbnail watch: %v", err)
	}
}

func logf(c *httpx.Ctx, format string, args ...any) {
	log.Printf("[%s] "+format, append([]any{c.CorrelationID}, args...)...)
}

func ctxTimeout() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 5*time.Second)
}
