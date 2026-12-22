package gateway

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"log"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// Options shlyuz sozlamasi (server.ts GatewayOptions va remote-gateway.ts).
type Options struct {
	Upstream       Upstream
	UpstreamOrigin string      // MeshCentral HTTPS origin: https://host:port
	UpstreamTLS    *tls.Config // faqat MeshCentral CA’si; tekshiruv hech qachon o‘chirilmaydi
	PublicOrigin   string      // brauzer ko‘radigan origin: ticket URL’i va WS Origin tekshiruvi
	FrameAncestor  string      // viewer’ni iframe’da ochadigan panel origin’i; bo‘sh bo‘lsa upstream XFO o‘zgarmaydi
	Now            func() time.Time
	OnEvent        func(Event) // log’dan tashqari (sinovlar)
}

const (
	ticketTTL       = 30 * time.Second
	maxHTMLBytes    = 5 << 20
	upstreamTimeout = 30 * time.Second
	policyViolation = 1008
)

type ticket struct {
	sessionID string
	expiresAt time.Time
}

type socket interface{ close(code int) }

type session struct {
	id       string
	upstream UpstreamSession
	sockets  map[socket]struct{}
	closed   bool
}

type revoke struct {
	done chan struct{}
	err  error
}

// Gateway broker.ts, registry.ts va tickets.ts: sessiyalar jarayon xotirasida, shuning uchun bekor qilish darhol (ADR 0003, 0006).
// Ticket va cookie qiymatlari saqlanmaydi (faqat SHA-256) va log’ga yozilmaydi.
// shortcut: registry bitta jarayonda; bir nechta Go nusxasida sessiya uni ochgan nusxada yashaydi (ticket, cookie va revoke shu
// nusxaga tushishi kerak). Ko‘p nusxali shlyuz kerak bo‘lsa registry umumiy holatga ko‘chiriladi.
type Gateway struct {
	opts      Options
	transport *http.Transport
	mu        sync.Mutex
	tickets   map[string]ticket
	sessions  map[string]*session
	cookies   map[string]string
	revoking  map[string]*revoke
	active    map[socket]struct{}
	onEnded   func(sessionID, reason string)
}

// New shlyuz. shortcut: upstream javob sarlavhasi 30 s ichida kelmasa 504 (Node’dagi soket jimlik taymeri o‘rnida); boshlangan
// tana oqimining jimligi alohida cheklanmaydi (brauzer uzilsa so‘rov to‘xtaydi), kerak bo‘lsa o‘qish taymeri qo‘shiladi.
func New(opts Options) *Gateway {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Gateway{opts: opts, tickets: map[string]ticket{}, sessions: map[string]*session{}, cookies: map[string]string{},
		revoking: map[string]*revoke{}, active: map[socket]struct{}{},
		transport: &http.Transport{TLSClientConfig: opts.UpstreamTLS, ResponseHeaderTimeout: upstreamTimeout, DisableCompression: true,
			MaxIdleConnsPerHost: 16, IdleConnTimeout: 30 * time.Second}}
}

func hash(v string) string {
	sum := sha256.Sum256([]byte(v))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func randomValue() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// OnSessionEnded shlyuz o‘zi yopgan sessiya (`superseded`, attach xatosi — `upstream_failed`): chaqiruvchi DB’da yopadi.
func (g *Gateway) OnSessionEnded(fn func(sessionID, reason string)) {
	g.mu.Lock()
	g.onEnded = fn
	g.mu.Unlock()
}

// emit tinglovchi xatosi shlyuz holatiga ta’sir qilmaydi.
func (g *Gateway) emit(e Event) {
	switch e.Type {
	case "ticket_rejected":
		log.Printf("RemoteGateway: Ticket rejected: %s", e.Reason)
	case "route_denied":
		log.Printf("RemoteGateway: Route denied (%s) for session %s: %s (%s)", e.Kind, e.SessionID, e.Path, e.Reason)
	case "frame_dropped":
		log.Printf("RemoteGateway: Frame dropped for session %s: %s %s (%s)", e.SessionID, e.Channel, e.Direction, e.Reason)
	case "upstream_error":
		log.Printf("RemoteGateway: Upstream error for session %s: %s", e.SessionID, e.Message)
	case "session_closed":
		log.Printf("RemoteGateway: Session %s closed: %s", e.SessionID, e.Reason)
	}
	func() {
		defer func() { recover() }()
		if g.opts.OnEvent != nil {
			g.opts.OnEvent(e)
		}
	}()
	// `revoked` — API’ning o‘z yopishi; qolganini shlyuz o‘zi yopdi va DB sessiyasi ham yopilishi kerak.
	if e.Type == "session_closed" && e.Reason != "revoked" {
		g.mu.Lock()
		fn := g.onEnded
		g.mu.Unlock()
		if fn != nil {
			reason := "upstream_failed"
			if e.Reason == "superseded" {
				reason = "superseded"
			}
			go fn(e.SessionID, reason)
		}
	}
}

// Open broker.ts open: avval upstream sessiya, keyin registry. Upstream xatosida sessiya yozilmaydi; ticket’lar IssueTicket bilan.
func (g *Gateway) Open(ctx context.Context, req DesktopRequest) error {
	up, err := g.opts.Upstream.Open(ctx, req)
	if err != nil {
		g.emit(Event{Type: "upstream_error", SessionID: req.SessionID, Message: err.Error()})
		return err
	}
	g.mu.Lock()
	_, dup := g.sessions[req.SessionID]
	if !dup {
		g.sessions[req.SessionID] = &session{id: req.SessionID, upstream: up, sockets: map[socket]struct{}{}}
	}
	g.mu.Unlock()
	if dup {
		// Ro‘yxatga olinmagan upstream sessiya yetim qolmasin; revoke xatosi jim yutilmaydi.
		if err := up.Revoke(context.WithoutCancel(ctx)); err != nil {
			g.emit(Event{Type: "upstream_error", SessionID: req.SessionID, Message: err.Error()})
		}
		return errors.New("Session already registered: " + req.SessionID)
	}
	return nil
}

// IsOpen sessiya registry’da va yopilmagan.
func (g *Gateway) IsOpen(sessionID string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	s := g.sessions[sessionID]
	return s != nil && !s.closed
}

// IssueTicket bir martalik ticket URL’i (30 s).
func (g *Gateway) IssueTicket(sessionID string) (string, time.Time, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if s := g.sessions[sessionID]; s == nil || s.closed {
		return "", time.Time{}, errors.New("Remote session is not open: " + sessionID)
	}
	now := g.opts.Now()
	for h, t := range g.tickets {
		if now.After(t.expiresAt) {
			delete(g.tickets, h)
		}
	}
	value := randomValue()
	expires := now.Add(ticketTTL)
	g.tickets[hash(value)] = ticket{sessionID: sessionID, expiresAt: expires}
	return g.opts.PublicOrigin + "/rs/redeem?ticket=" + value, expires, nil
}

// redeem qidirish va o‘chirish bitta qulf ostida: atomik.
func (g *Gateway) redeem(value string) (string, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h := hash(value)
	t, ok := g.tickets[h]
	if !ok {
		return "", "unknown"
	}
	delete(g.tickets, h)
	if g.opts.Now().After(t.expiresAt) {
		return "", "expired"
	}
	return t.sessionID, ""
}

// bindCookie yangi 32 baytli cookie qiymati; faqat hash saqlanadi.
func (g *Gateway) bindCookie(sessionID string) (string, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if s := g.sessions[sessionID]; s == nil || s.closed {
		return "", false
	}
	value := randomValue()
	g.cookies[hash(value)] = sessionID
	return value, true
}

func (g *Gateway) byCookie(value string) *session {
	if value == "" {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	s := g.sessions[g.cookies[hash(value)]]
	if s == nil || s.closed {
		return nil
	}
	return s
}

func (g *Gateway) get(id string) *session {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.sessions[id]
}

// Drop commit bo‘lgan yopilishdan keyin darhol: cookie’lar va soketlar (1008), so‘ng shu nusxada upstream revoke fonda.
// Outbox `remote.revoke` boshqa nusxada bajarilsa ham principal o‘chadi va registry o‘smaydi. Revoke xato bersa sessiya (yopiq
// holda) qoladi: shu nusxadagi outbox’ning keyingi Close’i qayta urinadi, aks holda principal’ni reconciler o‘chiradi.
func (g *Gateway) Drop(sessionID string) {
	g.mu.Lock()
	sockets, dropped := g.dropLocked(sessionID)
	g.mu.Unlock()
	for _, s := range sockets {
		s.close(policyViolation)
	}
	if dropped {
		go func() {
			if err := g.closeSession(context.Background(), sessionID); err != nil {
				g.emit(Event{Type: "upstream_error", SessionID: sessionID, Message: err.Error()})
			}
		}()
	}
}

func (g *Gateway) dropLocked(id string) ([]socket, bool) {
	s := g.sessions[id]
	if s == nil || s.closed {
		return nil, false
	}
	s.closed = true
	for h, sid := range g.cookies {
		if sid == id {
			delete(g.cookies, h)
		}
	}
	out := make([]socket, 0, len(s.sockets))
	for k := range s.sockets {
		out = append(out, k)
	}
	return out, true
}

// closeSession registry.ts close: avval soketlar (1008), keyin upstream revoke. Revoke jarayonda bo‘lsa o‘sha kutiladi;
// muvaffaqiyatdan keyin sessiya registry’dan o‘chadi, xato bo‘lsa keyingi chaqiruv qayta urinadi.
func (g *Gateway) closeSession(ctx context.Context, id string) error {
	g.mu.Lock()
	s := g.sessions[id]
	if s == nil {
		g.mu.Unlock()
		return nil
	}
	r := g.revoking[id]
	var sockets []socket
	if r == nil {
		sockets, _ = g.dropLocked(id)
		r = &revoke{done: make(chan struct{})}
		g.revoking[id] = r
		go func() {
			rctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			r.err = s.upstream.Revoke(rctx)
			cancel()
			g.mu.Lock()
			delete(g.revoking, id)
			if r.err == nil && g.sessions[id] == s {
				delete(g.sessions, id)
			}
			g.mu.Unlock()
			close(r.done)
		}()
	}
	g.mu.Unlock()
	for _, sock := range sockets {
		sock.close(policyViolation)
	}
	select {
	case <-r.done:
		return r.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close broker.ts close: soketlar 1008 bilan yopiladi, keyin principal o‘chiriladi; noma’lum yoki yopilgan sessiya — muvaffaqiyat.
func (g *Gateway) Close(ctx context.Context, sessionID string) error {
	g.mu.Lock()
	s := g.sessions[sessionID]
	wasOpen := s != nil && !s.closed
	g.mu.Unlock()
	err := g.closeSession(ctx, sessionID)
	if err != nil {
		g.emit(Event{Type: "upstream_error", SessionID: sessionID, Message: err.Error()})
	}
	if wasOpen {
		g.emit(Event{Type: "session_closed", SessionID: sessionID, Reason: "revoked"})
	}
	return err
}

// supersede brauzerda boshqa ochiq sessiya cookie’si bo‘lsa u almashtiriladi; yangi yo‘naltirish eskisining revoke’ini kutmaydi.
func (g *Gateway) supersede(old *session) {
	if !g.IsOpen(old.id) {
		return
	}
	done := make(chan error, 1)
	go func() { done <- g.closeSession(context.Background(), old.id) }()
	g.emit(Event{Type: "session_closed", SessionID: old.id, Reason: "superseded"})
	go func() {
		if err := <-done; err != nil {
			g.emit(Event{Type: "upstream_error", SessionID: old.id, Message: err.Error()})
		}
	}()
}

// Shutdown hamma WS juftini 1001 bilan yopadi (http.Server ro‘yxatida bo‘lmagan, hijack qilingan soketlar).
func (g *Gateway) Shutdown() {
	g.mu.Lock()
	all := make([]socket, 0, len(g.active))
	for s := range g.active {
		all = append(all, s)
	}
	g.mu.Unlock()
	for _, s := range all {
		s.close(1001)
	}
	g.transport.CloseIdleConnections()
}

func (g *Gateway) upstreamURL() *url.URL {
	u, _ := url.Parse(g.opts.UpstreamOrigin)
	return u
}
