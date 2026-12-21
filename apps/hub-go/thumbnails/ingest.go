package thumbnails

import (
	"errors"
	"log"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

type ingestConn struct {
	ws        *websocket.Conn
	deviceID  string
	lessonID  string // "" — dars tashqarisida, admin kuzatuvi ostida
	checkedAt time.Time
	alive     atomic.Bool
}

// ingestSocket `GET /device/thumbnails` (WS): qurilmadan JPEG miniaturalar, imzolangan upgrade. Rad etishlar Nest kabi xom
// holat qatori: 401 imzo, 409 doira. Kadr faqat Store’ga tushadi.
func (h *Hub) ingestSocket(c *httpx.Ctx) {
	r, w := c.R, c.W
	if r.Method != http.MethodGet || !websocket.IsWebSocketUpgrade(r) { // oddiy GET’ga Nest’da handler yo‘q
		httpx.Fail(w, r, "not_found", "", "")
		return
	}
	ctx, cancel := httpx.Work(c)
	device, err := deviceauth.Verify(ctx, h.db, r, nil, time.Now())
	if errors.Is(err, deviceauth.ErrUnauthenticated) {
		cancel()
		httpx.Refuse(w, http.StatusUnauthorized)
		return
	}
	var lessonID string
	var ok bool
	if err == nil {
		lessonID, ok, err = h.scopeOf(ctx, device.ID)
	}
	cancel()
	if err != nil {
		logf(c, "thumbnail upgrade: %v", err)
		httpx.Refuse(w, http.StatusInternalServerError)
		return
	}
	if !ok {
		httpx.Refuse(w, http.StatusConflict)
		return
	}
	// Qurilma imzosi tekshirilgan; brauzer CSWSH himoyasi bu yerda kerak emas.
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, HandshakeTimeout: 5 * time.Second}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // gorilla javobni o‘zi yozgan
	}
	h.serveIngest(ws, device.ID, lessonID)
}

// serveIngest bitta qurilmada bitta soket: yangisi eskisini almashtiradi (4000 replaced). Kadrlar ketma-ket qayta ishlanadi:
// a’zolik tekshiruvi kutilayotganda kelgan kadr undan o‘tib ketmaydi.
func (h *Hub) serveIngest(ws *websocket.Conn, deviceID, lessonID string) {
	conn := &ingestConn{ws: ws, deviceID: deviceID, lessonID: lessonID, checkedAt: h.now()}
	conn.alive.Store(true)
	h.mu.Lock()
	old := h.ingest[deviceID]
	h.ingest[deviceID] = conn
	h.mu.Unlock()
	if old != nil {
		closeWith(old.ws, 4000, "replaced")
	}
	defer func() {
		h.mu.Lock()
		if h.ingest[deviceID] == conn {
			delete(h.ingest, deviceID)
		}
		h.mu.Unlock()
		ws.Close()
	}()
	ws.SetReadLimit(MaxBytes) // oshsa gorilla 1009 bilan yopadi
	ws.SetPongHandler(func(string) error { conn.alive.Store(true); return nil })
	for {
		kind, data, err := ws.ReadMessage()
		if err != nil {
			return
		}
		if kind != websocket.BinaryMessage {
			closeWith(ws, websocket.CloseUnsupportedData, "binary only")
			return
		}
		if !h.frame(conn, data) {
			return
		}
	}
}

// frame false qaytarsa soket yopilgan.
func (h *Hub) frame(conn *ingestConn, data []byte) bool {
	// Almashtirilgan (4000) soketdan hali o‘qilmagan kadr yangi soketdan keyin saqlanib qolmasin.
	h.mu.Lock()
	current := h.ingest[conn.deviceID] == conn
	h.mu.Unlock()
	if !current {
		return false
	}
	at := h.now()
	if at.Sub(conn.checkedAt) >= membershipEvery {
		ctx, cancel := ctxTimeout()
		lessonID, ok, err := h.scopeOf(ctx, conn.deviceID)
		cancel()
		if err != nil {
			log.Printf("thumbnail frame: %v", err)
			return true // kadr saqlanmaydi, soket ochiq (Nest xatoni yutib davom etadi)
		}
		conn.checkedAt = at
		// Doira o‘zgarsa (dars boshlandi/tugadi, kuzatuv tugadi) kadr eski doirada saqlanmaydi; Companion yangi doirada qayta ulanadi.
		if !ok || lessonID != conn.lessonID {
			closeWith(conn.ws, 4409, "scope_changed")
			return false
		}
	}
	h.Store.Put(conn.deviceID, conn.lessonID, data)
	return true
}
