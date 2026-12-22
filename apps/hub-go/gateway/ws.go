package gateway

import (
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	maxPayload        = 4 << 20
	maxQueuedBytes    = 1 << 20 // upstream ochilguncha navbatdagi brauzer kadrlari
	closeGrace        = time.Second
	closeNormal       = 1000
	closeTooBig       = 1009
	closeInternal     = 1011
	frameWriteTimeout = upstreamTimeout
)

var channels = map[string]string{"/control.ashx": "control", "/meshrelay.ashx": "relay"}

// validCloseCode RFC 6455 7.4: 1005/1006/1015 va noma’lum diapazonlar yuborilmaydi.
func validCloseCode(code int) bool {
	return code >= 1000 && code <= 1014 && code != 1004 && code != 1005 && code != 1006 || code >= 3000 && code <= 4999
}

// rejectUpgrade rad etilgan upgrade: minimal javob va ulanish yopiladi.
func rejectUpgrade(w http.ResponseWriter, status int) {
	h := w.Header()
	h.Set("Connection", "close")
	h.Set("Content-Length", "0")
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(status)
}

var upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, HandshakeTimeout: 10 * time.Second}

// upgrade ws-proxy.ts upgrade: Origin aynan shlyuz origin’i (cross-site WebSocket hijacking’ga qarshi), so‘ng marshrut.
func (g *Gateway) upgrade(w http.ResponseWriter, r *http.Request, t Target, s *session) {
	if r.Header.Get("Origin") != g.opts.PublicOrigin || len(r.Header.Values("Origin")) != 1 {
		rejectUpgrade(w, 403)
		return
	}
	if strings.ToLower(r.Header.Get("Upgrade")) != "websocket" {
		rejectUpgrade(w, 400)
		return
	}
	ip := clientIP(r)
	if ip == "" {
		rejectUpgrade(w, 400)
		return
	}
	// Avval marshrut: yopiq sessiyaning RequestHeaders()i bo‘sh, so‘rov anonim ketib qolmasin.
	verdict := s.upstream.RouteWS(t)
	if !verdict.OK {
		g.emit(Event{Type: "route_denied", SessionID: s.id, Kind: "ws", Path: t.Path, Reason: verdict.Reason})
		rejectUpgrade(w, 403)
		return
	}
	channel, known := channels[t.Path]
	if !known || !strings.HasPrefix(verdict.UpstreamPath, "/") || strings.HasPrefix(verdict.UpstreamPath, "//") ||
		strings.HasPrefix(verdict.UpstreamPath, "/\\") {
		g.emit(Event{Type: "route_denied", SessionID: s.id, Kind: "ws", Path: t.Path, Reason: "unknown_channel"})
		rejectUpgrade(w, 403)
		return
	}
	headers := sanitizeRequestHeaders(r.Header)
	extra, err := s.upstream.RequestHeaders()
	if err != nil {
		g.emit(Event{Type: "upstream_error", SessionID: s.id, Message: err.Error()})
		rejectUpgrade(w, 502)
		return
	}
	for k, v := range extra {
		headers[strings.ToLower(k)] = v
	}
	// WS klienti o‘zi boshqaradigan handshake headerlari upstream’ga ko‘chirilmaydi.
	for name := range headers {
		switch name {
		case "host", "origin", "connection", "upgrade", "content-length", "transfer-encoding":
			delete(headers, name)
		default:
			if strings.HasPrefix(name, "sec-websocket-") {
				delete(headers, name)
			}
		}
	}
	headers["x-forwarded-for"] = ip // faqat shlyuz soketidan
	browser, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // gorilla 400 javobni o‘zi yozgan
	}
	browser.SetReadLimit(maxPayload)
	if !g.IsOpen(s.id) {
		browser.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(policyViolation, ""), time.Now().Add(closeGrace))
		time.AfterFunc(closeGrace, func() { browser.Close() })
		return
	}
	p := &pair{g: g, s: s, channel: channel, filter: verdict.Filter, browser: browser}
	p.run(verdict.UpstreamPath, headers)
}

type frame struct {
	kind int
	data []byte
}

// pair bitta brauzer ↔ upstream WS jufti (ws-proxy.ts proxyPair).
// shortcut: Node bufferedAmount o‘rnida yozish bloklanadi (manba o‘qilmay turadi) va 30 s yozish muddati bor; sekin manzil
// juftni 1011 bilan yopadi, 4x chegara bilan 1008 emas.
type pair struct {
	g        *Gateway
	s        *session
	channel  string
	filter   FrameFilter
	browser  *websocket.Conn
	mu       sync.Mutex
	upstream *websocket.Conn
	dialing  bool // upstream ochilmoqda yoki navbat uzatilmoqda: brauzer kadrlari navbatga tushadi
	finished bool // brauzer tomoni yopildi
	closing  bool // shlyuz o‘zi yopmoqda: upstream xatosi upstream_error emas
	sentEnd  bool // brauzerga close kadri yuborilgan
	queue    []frame
	queued   int
	bw, uw   sync.Mutex
}

func (p *pair) close(code int) { p.closeBoth(code) }

func (p *pair) run(upstreamPath string, headers map[string]string) {
	g := p.g
	g.mu.Lock()
	p.s.sockets[p] = struct{}{}
	g.active[p] = struct{}{}
	g.mu.Unlock()
	p.dialing = true
	go p.dial(upstreamPath, headers)
	go p.readBrowser()
}

func (p *pair) dial(path string, headers map[string]string) {
	up := p.g.upstreamURL()
	h := http.Header{}
	for k, v := range headers {
		h[http.CanonicalHeaderKey(k)] = []string{v}
	}
	h.Set("Origin", p.g.opts.UpstreamOrigin)
	dialer := websocket.Dialer{TLSClientConfig: p.g.opts.UpstreamTLS, HandshakeTimeout: upstreamTimeout}
	conn, res, err := dialer.Dial("wss://"+up.Host+path, h)
	if res != nil && res.Body != nil {
		res.Body.Close()
	}
	p.mu.Lock()
	if err != nil {
		p.dialing = false
		quiet := p.finished || p.closing
		p.mu.Unlock()
		if !quiet {
			msg := err.Error()
			if res != nil {
				msg = "Unexpected server response: " + strconv.Itoa(res.StatusCode)
			}
			p.g.emit(Event{Type: "upstream_error", SessionID: p.s.id, Message: msg})
			p.closeBoth(closeInternal)
		}
		return
	}
	conn.SetReadLimit(maxPayload)
	p.upstream = conn
	if p.finished || p.closing || !p.g.IsOpen(p.s.id) {
		p.dialing = false
		p.mu.Unlock()
		p.closeBoth(policyViolation)
		return
	}
	p.mu.Unlock()
	go p.readUpstream()
	// Navbat bo‘shaguncha brauzer kadrlari navbatga tushishda davom etadi (dialing): yuqoriga kadrlarni faqat bitta goroutine
	// tartib bilan uzatadi, relay filtri esa protokol tanlanishini kadrlar kelgan tartibda ko‘radi.
	for {
		p.mu.Lock()
		queue := p.queue
		p.queue, p.queued = nil, 0
		if len(queue) == 0 {
			p.dialing = false
			p.mu.Unlock()
			return
		}
		p.mu.Unlock()
		for _, f := range queue {
			p.forward("up", f)
		}
	}
}

func (p *pair) readBrowser() {
	for {
		kind, data, err := p.browser.ReadMessage()
		if err != nil {
			if _, isClose := err.(*websocket.CloseError); !isClose {
				p.closeBoth(closeInternal)
			}
			break
		}
		p.mu.Lock()
		if p.dialing {
			p.queued += len(data)
			if p.queued > maxQueuedBytes {
				p.queue = nil
				p.mu.Unlock()
				p.closeBoth(closeTooBig)
				continue
			}
			p.queue = append(p.queue, frame{kind, data})
			p.mu.Unlock()
			continue
		}
		ready := p.upstream != nil
		p.mu.Unlock()
		if ready { // dial xatosidan keyin kadrlar tashlanadi (juft yopilmoqda)
			p.forward("up", frame{kind, data})
		}
	}
	p.mu.Lock()
	p.finished, p.queue = true, nil
	up := p.upstream
	p.mu.Unlock()
	p.g.mu.Lock()
	delete(p.s.sockets, p)
	delete(p.g.active, p)
	p.g.mu.Unlock()
	p.browser.Close()
	if up != nil {
		up.Close()
	}
}

func (p *pair) readUpstream() {
	for {
		kind, data, err := p.upstream.ReadMessage()
		if err != nil {
			if ce, isClose := err.(*websocket.CloseError); isClose {
				code := ce.Code
				if !validCloseCode(code) {
					code = closeNormal
				}
				p.closeBrowser(code)
			} else {
				p.mu.Lock()
				quiet := p.finished || p.closing
				p.mu.Unlock()
				if !quiet {
					p.g.emit(Event{Type: "upstream_error", SessionID: p.s.id, Message: err.Error()})
					p.closeBoth(closeInternal)
				} else {
					p.closeBrowser(closeNormal)
				}
			}
			return
		}
		p.forward("down", frame{kind, data})
	}
}

// forward kadr filtri (shu ulanishniki): rad etilgan kadr tashlanadi, filtr istisnosi ulanishni yopadi.
func (p *pair) forward(direction string, f frame) {
	binary := f.kind == websocket.BinaryMessage
	var verdict FrameVerdict
	panicked := func() (failed bool) {
		defer func() {
			if recover() != nil {
				failed = true
			}
		}()
		verdict = p.filter(direction, f.data, binary)
		return false
	}()
	if panicked {
		p.g.emit(Event{Type: "frame_dropped", SessionID: p.s.id, Channel: p.channel, Direction: direction, Reason: "filter_error"})
		p.closeBoth(closeInternal)
		return
	}
	if !verdict.OK {
		p.g.emit(Event{Type: "frame_dropped", SessionID: p.s.id, Channel: p.channel, Direction: direction, Reason: verdict.Reason})
		return
	}
	dst, lock := p.browser, &p.bw
	if direction == "up" {
		p.mu.Lock()
		dst = p.upstream
		p.mu.Unlock()
		lock = &p.uw
	}
	lock.Lock()
	dst.SetWriteDeadline(time.Now().Add(frameWriteTimeout))
	err := dst.WriteMessage(f.kind, verdict.Data)
	lock.Unlock()
	if err != nil {
		p.closeBoth(closeInternal)
	}
}

// closeBrowser brauzerga close kadri; javob kelmasa 1 s dan keyin soket uziladi.
func (p *pair) closeBrowser(code int) {
	p.mu.Lock()
	if p.sentEnd || p.finished {
		p.mu.Unlock()
		return
	}
	p.sentEnd = true
	p.mu.Unlock()
	p.browser.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, ""), time.Now().Add(closeGrace))
	time.AfterFunc(closeGrace, func() { p.browser.Close() })
}

// closeBoth upstream close tasdig‘i kutilmaydi: haqiqiy MeshCentral relay’lari uni juda kech beradi.
func (p *pair) closeBoth(code int) {
	p.mu.Lock()
	p.closing = true
	up := p.upstream
	p.mu.Unlock()
	p.closeBrowser(code)
	if up != nil {
		up.Close()
	}
}
