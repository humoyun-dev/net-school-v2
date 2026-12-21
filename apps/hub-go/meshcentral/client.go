package meshcentral

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	mrand "math/rand/v2"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// Options control-client.ts MeshControlClientOptions. CA majburiy: tizim CA’lari ishlatilmaydi, tekshiruv hech qachon o‘chmaydi.
type Options struct {
	URL, Username, Password string
	CA                      []byte // PEM
	ServerName              string // standart: URL hostname
	RequestTimeout          time.Duration
	MaxMessageBytes         int64
	ReconnectMin            time.Duration
	ReconnectMax            time.Duration
	ConnectTimeout          time.Duration // TLS handshake + serverinfo kelguncha
	HeartbeatInterval       time.Duration // ping oralig‘i; ikki oraliqda pong yo‘q — ulanish o‘lik
}

// Requester control.ashx so‘rovchisi (MeshRequester). byTag: `users` kabi action’lar muvaffaqiyatda responseid emas, `tag`ni
// qaytaradi (meshuser.js serverCommandUsers), shuning uchun ikkala kalit yuboriladi.
type Requester interface {
	Request(ctx context.Context, action string, payload map[string]any, byTag bool) (json.RawMessage, error)
	OnMessage(handler func(msg json.RawMessage)) (unsubscribe func())
	OnResync(handler func()) (unsubscribe func())
}

type reply struct {
	msg json.RawMessage
	err error
}

type pending struct {
	byTag bool
	done  chan reply
}

// Client control.ashx ustidan bitta doimiy ulanish: responseid bo‘yicha javob, timeout, qayta ulanish va resync.
type Client struct {
	opts Options
	tls  *tls.Config

	mu       sync.Mutex
	conn     *websocket.Conn
	ready    bool
	closed   bool
	fatal    *Error
	attempt  int
	pending  map[string]*pending
	handlers map[int]func(json.RawMessage)
	resyncs  map[int]func()
	nextID   int
	timer    *time.Timer
	readDone chan struct{}
	writeMu  sync.Mutex
}

// NewClient sozlamani tekshiradi; ulanmaydi (Connect).
func NewClient(opts Options) (*Client, error) {
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(opts.CA) {
		return nil, errors.New("MESHCENTRAL_CA must be a PEM certificate")
	}
	u, err := url.Parse(opts.URL)
	if err != nil || u.Scheme != "wss" || u.Host == "" {
		return nil, errors.New("MESHCENTRAL_URL must be a wss:// URL")
	}
	name := opts.ServerName
	if name == "" {
		name = u.Hostname()
	}
	def := func(d *time.Duration, v time.Duration) {
		if *d <= 0 {
			*d = v
		}
	}
	def(&opts.RequestTimeout, 10*time.Second)
	def(&opts.ReconnectMin, time.Second)
	def(&opts.ReconnectMax, 30*time.Second)
	def(&opts.ConnectTimeout, 15*time.Second)
	def(&opts.HeartbeatInterval, 30*time.Second)
	if opts.MaxMessageBytes <= 0 {
		opts.MaxMessageBytes = 4 << 20
	}
	return &Client{opts: opts, tls: &tls.Config{RootCAs: pool, ServerName: name, MinVersion: tls.VersionTLS12},
		pending: map[string]*pending{}, handlers: map[int]func(json.RawMessage){}, resyncs: map[int]func(){}}, nil
}

// TLSConfig MeshCentral HTTPS so‘rovlari uchun ayni CA va server nomi (viewer login, o‘rnatuvchi, shlyuz).
func (c *Client) TLSConfig() *tls.Config { return c.tls.Clone() }

// Connect birinchi ulanish. Xato bo‘lsa qaror chaqiruvchida (KeepConnected); keyingi uzilishlarni klient o‘zi tiklaydi.
func (c *Client) Connect() error { return c.open() }

// Connected serverinfo kelgan va uzilmagan ulanish (health); qayta ulanish paytida false.
func (c *Client) Connected() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ready && !c.closed && c.fatal == nil
}

// Close kutilayotgan so‘rovlarni xato bilan tugatadi va ulanishni yopadi; qayta ulanmaydi.
func (c *Client) Close() {
	c.mu.Lock()
	c.closed = true
	if c.timer != nil {
		c.timer.Stop()
	}
	c.failPending(CodeUnavailable, "Client closed")
	conn, done := c.conn, c.readDone
	c.mu.Unlock()
	if conn == nil {
		return
	}
	conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
	conn.Close()
	<-done
}

func (c *Client) Request(ctx context.Context, action string, payload map[string]any, byTag bool) (json.RawMessage, error) {
	c.mu.Lock()
	if c.fatal != nil {
		c.mu.Unlock()
		return nil, c.fatal
	}
	conn := c.conn
	if c.closed || !c.ready || conn == nil {
		c.mu.Unlock()
		return nil, newError(CodeUnavailable, "Not connected to MeshCentral")
	}
	id := randomUUID()
	p := &pending{byTag: byTag, done: make(chan reply, 1)}
	c.pending[id] = p
	c.mu.Unlock()
	frame := map[string]any{}
	for k, v := range payload {
		frame[k] = v
	}
	frame["action"], frame["responseid"] = action, id
	// Tag rejimida tag === responseid: muvaffaqiyat javobi tag bilan, rad javobi responseid bilan keladi.
	if byTag {
		frame["tag"] = id
	}
	text, err := json.Marshal(frame)
	if err == nil {
		c.writeMu.Lock()
		conn.SetWriteDeadline(time.Now().Add(c.opts.RequestTimeout))
		err = conn.WriteMessage(websocket.TextMessage, text)
		c.writeMu.Unlock()
	}
	if err != nil {
		c.forget(id)
		return nil, newError(CodeUnavailable, err.Error())
	}
	timer := time.NewTimer(c.opts.RequestTimeout)
	defer timer.Stop()
	select {
	case r := <-p.done:
		return r.msg, r.err
	case <-timer.C:
		c.forget(id)
		return nil, newError(CodeTimeout, "No response to "+action)
	case <-ctx.Done():
		c.forget(id)
		return nil, newError(CodeTimeout, "No response to "+action+": "+ctx.Err().Error())
	}
}

func (c *Client) forget(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

func (c *Client) OnMessage(handler func(json.RawMessage)) func() {
	return c.subscribe(func(id int) { c.handlers[id] = handler }, func(id int) { delete(c.handlers, id) })
}

func (c *Client) OnResync(handler func()) func() {
	return c.subscribe(func(id int) { c.resyncs[id] = handler }, func(id int) { delete(c.resyncs, id) })
}

func (c *Client) subscribe(add, remove func(int)) func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.nextID++
	id := c.nextID
	add(id)
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		remove(id)
	}
}

// connState bitta ulanishning xatosi: o‘qish sikli, tayyorlik taymeri va heartbeat birga yozadi.
type connState struct {
	mu      sync.Mutex
	failure *Error
}

func (s *connState) fail(e *Error) {
	s.mu.Lock()
	if s.failure == nil {
		s.failure = e
	}
	s.mu.Unlock()
}

func (s *connState) get() *Error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.failure
}

func (c *Client) open() error {
	auth := base64.StdEncoding.EncodeToString([]byte(c.opts.Username)) + "," + base64.StdEncoding.EncodeToString([]byte(c.opts.Password))
	dialer := websocket.Dialer{TLSClientConfig: c.tls, HandshakeTimeout: c.opts.ConnectTimeout}
	conn, resp, err := dialer.Dial(c.opts.URL, http.Header{"X-Meshauth": {auth}})
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		e := classify(err, false)
		c.mu.Lock()
		c.afterClose(e, false)
		c.mu.Unlock()
		return e
	}
	conn.SetReadLimit(c.opts.MaxMessageBytes)
	state := &connState{}
	settled := make(chan error, 1)
	var once sync.Once
	settle := func(err error) { once.Do(func() { settled <- err }) }
	done := make(chan struct{})
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		conn.Close()
		return newError(CodeUnavailable, "Client closed")
	}
	c.conn, c.readDone = conn, done
	c.mu.Unlock()
	// Osilgan server (serverinfo yo‘q) oddiy uzilish kabi yopiladi, shunda qayta ulanish davom etadi.
	readyTimer := time.AfterFunc(c.opts.ConnectTimeout, func() {
		state.fail(newError(CodeTimeout, "MeshCentral did not become ready"))
		conn.Close()
	})
	var alive atomic.Bool
	alive.Store(true)
	conn.SetPongHandler(func(string) error { alive.Store(true); return nil })
	stopBeat := make(chan struct{})
	go func() {
		defer close(done)
		defer close(stopBeat)
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				state.fail(classify(err, true))
				break
			}
			c.dispatch(data, state, readyTimer, settle, conn, &alive, stopBeat)
		}
		readyTimer.Stop()
		conn.Close()
		c.mu.Lock()
		if c.conn == conn {
			c.conn = nil
		}
		wasReady := c.ready
		c.ready = false
		c.failPending(CodeUnavailable, "Connection to MeshCentral lost")
		failure := state.get()
		if failure == nil {
			failure = newError(CodeUnavailable, "Connection closed before ready")
		}
		settle(failure)
		c.afterClose(failure, wasReady)
		c.mu.Unlock()
	}()
	return <-settled
}

// afterClose c.mu ostida: auth/TLS xatosi tayyor bo‘lgan yoki qayta ulanayotgan klientni butunlay to‘xtatadi, boshqa uzilish
// qayta ulanishni rejalashtiradi. Birinchi Connect() xatosida qaror chaqiruvchida.
func (c *Client) afterClose(err *Error, wasReady bool) {
	retrying := wasReady || c.attempt > 0
	if err.Code == CodeAuthFailed || err.Code == CodeTLSFailed {
		if retrying {
			c.fatal = err
		}
		return
	}
	if !retrying || c.closed {
		return
	}
	limit := min(c.opts.ReconnectMax, c.opts.ReconnectMin<<min(c.attempt, 30))
	c.attempt++
	c.timer = time.AfterFunc(time.Duration(mrand.Int64N(int64(limit)+1)), func() { c.open() })
}

func (c *Client) dispatch(data []byte, state *connState, readyTimer *time.Timer, settle func(error), conn *websocket.Conn,
	alive *atomic.Bool, stopBeat chan struct{}) {
	var msg map[string]json.RawMessage
	if json.Unmarshal(data, &msg) != nil || msg == nil {
		return
	}
	action := str(msg["action"])
	if action == "close" && str(msg["cause"]) == "noauth" {
		var detail any
		json.Unmarshal(msg["msg"], &detail)
		state.fail(newError(CodeAuthFailed, "MeshCentral rejected credentials", detail))
		return
	}
	c.mu.Lock()
	if action == "serverinfo" && !c.ready {
		reconnected := c.attempt > 0
		c.ready, c.attempt = true, 0
		readyTimer.Stop()
		var resyncs []func()
		if reconnected {
			for _, h := range c.resyncs {
				resyncs = append(resyncs, h)
			}
		}
		c.mu.Unlock()
		go c.heartbeat(conn, alive, stopBeat)
		settle(nil)
		for _, h := range resyncs {
			notify(func() { h() })
		}
		return
	}
	id := str(msg["responseid"])
	p := c.pending[id]
	if p == nil {
		if tag := str(msg["tag"]); tag != "" {
			if t := c.pending[tag]; t != nil && t.byTag {
				id, p = tag, t
			}
		}
	}
	if p != nil {
		delete(c.pending, id)
		c.mu.Unlock()
		raw, has := msg["result"]
		if !has || str(raw) == "ok" {
			p.done <- reply{msg: data}
			return
		}
		var detail any
		json.Unmarshal(raw, &detail)
		p.done <- reply{err: newError(CodeRejected, "MeshCentral rejected "+action, detail)}
		return
	}
	handlers := make([]func(json.RawMessage), 0, len(c.handlers))
	for _, h := range c.handlers {
		handlers = append(handlers, h)
	}
	c.mu.Unlock()
	for _, h := range handlers {
		notify(func() { h(data) })
	}
}

func (c *Client) heartbeat(conn *websocket.Conn, alive *atomic.Bool, stop chan struct{}) {
	t := time.NewTicker(c.opts.HeartbeatInterval)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			if !alive.Swap(false) {
				conn.Close()
				return
			}
			conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(c.opts.HeartbeatInterval))
		}
	}
}

func (c *Client) failPending(code, message string) {
	for id, p := range c.pending {
		p.done <- reply{err: newError(code, message)}
		delete(c.pending, id)
	}
}

// notify subscriber xatosi transportni yiqitmaydi va qolganlarni to‘xtatmaydi.
func notify(f func()) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("MeshCentral subscriber failed: %v", r)
		}
	}()
	f()
}

// classify control-client.ts TLS_ERROR: sertifikat va TLS xatolari upstream_tls_failed, qolgani upstream_unavailable.
func classify(err error, afterHandshake bool) *Error {
	var verify *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var host x509.HostnameError
	var invalid x509.CertificateInvalidError
	var header tls.RecordHeaderError
	var alert tls.AlertError
	if !afterHandshake && (errors.As(err, &verify) || errors.As(err, &authority) || errors.As(err, &host) || errors.As(err, &invalid) ||
		errors.As(err, &header) || errors.As(err, &alert)) {
		return newError(CodeTLSFailed, "TLS verification failed: "+err.Error())
	}
	return newError(CodeUnavailable, err.Error())
}

// str JSON satri bo‘lsa qiymati, aks holda "".
func str(raw json.RawMessage) string {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return s
}

// randomUUID `crypto.randomUUID()`: v4.
func randomUUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
