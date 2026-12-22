package gateway_test

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
)

// admin MeshCentral admin so‘rovchisining o‘xshashi: principal yaratish va o‘chirishni yozib boradi.
type admin struct {
	mu   sync.Mutex
	sent []string
}

func (a *admin) Request(_ context.Context, action string, _ map[string]any, _ bool) (json.RawMessage, error) {
	a.mu.Lock()
	a.sent = append(a.sent, action)
	a.mu.Unlock()
	return json.RawMessage(`{"result":"ok"}`), nil
}
func (a *admin) OnMessage(func(json.RawMessage)) func() { return func() {} }
func (a *admin) OnResync(func()) func()                 { return func() {} }
func (a *admin) actions() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return strings.Join(a.sent, ",")
}

type stack struct {
	gw       *gateway.Gateway
	origin   string
	client   *http.Client
	tls      *tls.Config
	admin    *admin
	hits     sync.Map // upstream ko‘rgan yo‘llar
	events   chan gateway.Event
	upstream *httptest.Server
}

const node = "node//abc"

func newStack(t *testing.T) *stack {
	page, err := os.ReadFile("../meshcentral/testdata/viewer-page.html")
	if err != nil {
		t.Fatal(err)
	}
	s := &stack{admin: &admin{}, events: make(chan gateway.Event, 100)}
	up := websocket.Upgrader{}
	s.upstream = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.hits.Store(r.URL.RequestURI(), r.Header.Get("Cookie")+"|"+r.Header.Get("X-Forwarded-For"))
		switch {
		case r.URL.Path == "/meshrelay.ashx":
			// Sekin upstream: brauzer kadrlari dial davomida navbatda kutadi va tartib saqlanishi shart.
			time.Sleep(150 * time.Millisecond)
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			for {
				kind, data, err := c.ReadMessage()
				if err != nil {
					return
				}
				c.WriteMessage(kind, data)
			}
		case r.URL.Path == "/control.ashx":
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			c.WriteMessage(websocket.TextMessage, []byte(`{"action":"authcookie","cookie":"REALCOOKIE","rcookie":"REALRELAY"}`))
			for {
				kind, data, err := c.ReadMessage()
				if err != nil {
					return
				}
				c.WriteMessage(kind, data)
			}
		case r.URL.Path == "/":
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("X-Frame-Options", "DENY")
			w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
			w.Write(page)
		case r.URL.Path == "/scripts/x.js":
			w.Header().Add("Set-Cookie", "xid=2; path=/")
			io.WriteString(w, "js")
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(s.upstream.Close)
	s.tls = s.upstream.Client().Transport.(*http.Transport).TLSClientConfig
	var handler atomic.Pointer[gateway.Gateway]
	front := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { handler.Load().ServeHTTP(w, r) }))
	front.StartTLS()
	t.Cleanup(front.Close)
	s.origin = front.URL
	login := func(context.Context, meshcentral.Endpoint, string, string, string) (*meshcentral.CookieJar, error) {
		jar := &meshcentral.CookieJar{}
		jar.Absorb([]string{"xid=1", "xid.sig=s"})
		return jar, nil
	}
	s.gw = gateway.New(gateway.Options{
		Upstream: &meshcentral.ViewerUpstream{Admin: s.admin, Endpoint: meshcentral.Endpoint{Origin: s.upstream.URL, TLS: s.tls},
			PublicHost: strings.TrimPrefix(front.URL, "https://"), Login: login},
		UpstreamOrigin: s.upstream.URL, UpstreamTLS: s.tls, PublicOrigin: front.URL, FrameAncestor: "https://panel.example",
		OnEvent: func(e gateway.Event) { s.events <- e },
	})
	handler.Store(s.gw)
	t.Cleanup(s.gw.Shutdown)
	s.client = front.Client()
	s.client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return s
}

func (s *stack) get(t *testing.T, path, cookie string) (*http.Response, string) {
	req, _ := http.NewRequest("GET", s.origin+path, nil)
	if cookie != "" {
		req.Header.Set("Cookie", gateway.Cookie+"="+cookie)
	}
	res, err := s.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res, string(body)
}

func (s *stack) open(t *testing.T, id, mode string) string {
	if err := s.gw.Open(t.Context(), gateway.DesktopRequest{SessionID: id, Mode: mode, NodeID: "abc"}); err != nil {
		t.Fatal(err)
	}
	ticketURL, expires, err := s.gw.IssueTicket(id)
	if err != nil || !expires.After(time.Now()) || !strings.HasPrefix(ticketURL, s.origin+"/rs/redeem?ticket=") {
		t.Fatal(ticketURL, err)
	}
	u, _ := url.Parse(ticketURL)
	res, _ := s.get(t, u.RequestURI(), "")
	if res.StatusCode != 303 || res.Header.Get("Location") != meshcentral.ViewerEntryPath(node) {
		t.Fatalf("redeem: %d %v", res.StatusCode, res.Header)
	}
	cookie := res.Header.Get("Set-Cookie")
	if !strings.HasSuffix(cookie, "; HttpOnly; Secure; SameSite=Strict; Path=/") || res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("cookie: %q", cookie)
	}
	if again, _ := s.get(t, u.RequestURI(), ""); again.StatusCode != 403 {
		t.Fatalf("qayta redeem: %d", again.StatusCode)
	}
	return strings.TrimPrefix(strings.Split(cookie, ";")[0], gateway.Cookie+"=")
}

func (s *stack) dial(path, cookie, origin string) (*websocket.Conn, *http.Response, error) {
	d := websocket.Dialer{TLSClientConfig: s.tls}
	h := http.Header{"Origin": {origin}}
	if cookie != "" {
		h.Set("Cookie", gateway.Cookie+"="+cookie)
	}
	return d.Dial("wss"+strings.TrimPrefix(s.origin, "https")+path, h)
}

// Shlyuz faqat ruxsat ro‘yxatidagi yo‘llarni uzatadi; kredensial brauzerga chiqmaydi.
func TestGatewayHTTP(t *testing.T) {
	s := newStack(t)
	cookie := s.open(t, "s-1", "view")
	if !strings.HasPrefix(s.admin.actions(), "adduser,adddeviceuser") {
		t.Fatal(s.admin.actions())
	}
	res, body := s.get(t, meshcentral.ViewerEntryPath(node), cookie)
	if res.StatusCode != 200 || strings.Contains(body, "var authCookie = '") && !strings.Contains(body, "var authCookie = 'nsh_") ||
		!strings.Contains(body, "var serverPublicNamePort = '"+strings.TrimPrefix(s.origin, "https://")+"';") {
		t.Fatalf("kirish sahifasi: %d", res.StatusCode)
	}
	if res.Header.Get("X-Frame-Options") != "" || res.Header.Get("Content-Security-Policy") != "default-src 'self'; frame-ancestors https://panel.example" ||
		res.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("sarlavhalar: %v", res.Header)
	}
	if res, body := s.get(t, "/scripts/x.js", cookie); res.StatusCode != 200 || body != "js" || res.Header.Get("Set-Cookie") != "" {
		t.Fatalf("statik: %d %q %v", res.StatusCode, body, res.Header)
	}
	if v, _ := s.hits.Load("/scripts/x.js"); !strings.HasPrefix(v.(string), "xid=1; xid.sig=s|127.0.0.1") {
		t.Fatalf("upstream sarlavhalari: %v", v)
	}
	for _, path := range []string{"/logout", "/scripts/../x", "/scripts/%2e%2e/x", "/?gotonode=xyz&viewmode=11&hide=31", "/meshrelay.ashx", "//evil/x"} {
		res, body := s.get(t, path, cookie)
		if res.StatusCode != 403 && res.StatusCode != 400 || strings.Contains(body, "REAL") {
			t.Errorf("%s: %d", path, res.StatusCode)
		}
		if _, hit := s.hits.Load(path); hit {
			t.Errorf("%s upstream’ga yetib bordi", path)
		}
	}
	if res, _ := s.get(t, "/scripts/x.js", ""); res.StatusCode != 401 {
		t.Fatalf("cookie’siz: %d", res.StatusCode)
	}
	req, _ := http.NewRequest("GET", s.origin+"/scripts/x.js", strings.NewReader("smuggle"))
	req.Header.Set("Cookie", gateway.Cookie+"="+cookie)
	if res, err := s.client.Do(req); err != nil || res.StatusCode != 400 {
		t.Fatalf("tanali so‘rov: %v", res)
	}
	if res, _ := s.get(t, "/rs/redeem?ticket=nope", ""); res.StatusCode != 403 {
		t.Fatalf("noma’lum ticket: %d", res.StatusCode)
	}
	// Ikkinchi sessiya shu brauzerda redeem qilinsa birinchisi `superseded` bilan yopiladi.
	ended := make(chan string, 1)
	s.gw.OnSessionEnded(func(id, reason string) { ended <- id + ":" + reason })
	_ = s.open(t, "s-2", "view")
	ticketURL, _, _ := s.gw.IssueTicket("s-2")
	u, _ := url.Parse(ticketURL)
	req, _ = http.NewRequest("GET", s.origin+u.RequestURI(), nil)
	req.Header.Set("Cookie", gateway.Cookie+"="+cookie)
	if res, err := s.client.Do(req); err != nil || res.StatusCode != 303 {
		t.Fatal(err)
	}
	select {
	case got := <-ended:
		if got != "s-1:superseded" {
			t.Fatal(got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("superseded bo‘lmadi")
	}
	if s.gw.IsOpen("s-1") || !s.gw.IsOpen("s-2") {
		t.Fatal("registry holati")
	}
}

func TestGatewayWebSocket(t *testing.T) {
	s := newStack(t)
	cookie := s.open(t, "s-1", "view")
	if _, res, err := s.dial("/control.ashx", cookie, "https://evil.example"); err == nil || res.StatusCode != 403 {
		t.Fatal("begona Origin")
	}
	if _, res, err := s.dial("/control.ashx?x=1", cookie, s.origin); err == nil || res.StatusCode != 403 {
		t.Fatal("so‘rovli control.ashx")
	}
	if _, res, err := s.dial("/control.ashx", "", s.origin); err == nil || res.StatusCode != 401 {
		t.Fatal("cookie’siz")
	}
	c, _, err := s.dial("/control.ashx", cookie, s.origin)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, first, err := c.ReadMessage()
	if err != nil || strings.Contains(string(first), "REAL") || !strings.Contains(string(first), `"cookie":"nsh_`) {
		t.Fatalf("authcookie: %s %v", first, err)
	}
	c.WriteMessage(websocket.TextMessage, []byte(`{"action":"getcookie"}`))
	c.WriteMessage(websocket.TextMessage, []byte(`{"action":"ping"}`))
	if _, echo, err := c.ReadMessage(); err != nil || string(echo) != `{"action":"ping"}` {
		t.Fatalf("ruxsat etilgan kadr: %s %v", echo, err)
	}
	// Commit bo‘lgan yopilishdan keyin soket 1008 bilan uziladi.
	s.gw.Drop("s-1")
	_, _, err = c.ReadMessage()
	if ce, ok := err.(*websocket.CloseError); !ok || ce.Code != 1008 {
		t.Fatalf("yopilish: %v", err)
	}
	if err := s.gw.Close(t.Context(), "s-1"); err != nil || !strings.HasSuffix(s.admin.actions(), "deleteuser") {
		t.Fatal(err, s.admin.actions())
	}
	if err := s.gw.Close(t.Context(), "s-1"); err != nil {
		t.Fatal("takroriy yopish", err)
	}
	reasons := map[string]bool{}
	for len(s.events) > 0 {
		e := <-s.events
		reasons[e.Type+":"+e.Reason] = true
	}
	if !reasons["frame_dropped:action:<other>"] || !reasons["route_denied:control_query"] {
		t.Fatalf("hodisalar: %v", reasons)
	}
}

func TestFakeUpstreamRevokeRetry(t *testing.T) {
	up := &gateway.FakeUpstream{}
	gw := gateway.New(gateway.Options{Upstream: up, PublicOrigin: "https://gw.example"})
	if err := gw.Open(t.Context(), gateway.DesktopRequest{SessionID: "a"}); err != nil {
		t.Fatal(err)
	}
	first := up.Session("a")
	if err := gw.Open(t.Context(), gateway.DesktopRequest{SessionID: "a"}); err == nil || up.Session("a").Revokes() != 1 {
		t.Fatal("takroriy ro‘yxat yoki yetim upstream sessiya")
	}
	first.RevokeFailures = 1
	if err := gw.Close(t.Context(), "a"); err == nil || gw.IsOpen("a") {
		t.Fatal("revoke xatosi qaytmadi yoki sessiya ochiq qoldi")
	}
	if _, _, err := gw.IssueTicket("a"); err == nil {
		t.Fatal("yopiq sessiyaga ticket")
	}
	if err := gw.Close(t.Context(), "a"); err != nil || first.Revokes() != 2 {
		t.Fatal("qayta urinish", err)
	}
	if err := gw.Close(t.Context(), "unknown"); err != nil {
		t.Fatal(err)
	}
}

// Brauzer upstream dial davomida va undan keyin uzluksiz yuboradi: kadrlar tartibi saqlanadi va relay filtri bir vaqtda ikki
// goroutine’dan chaqirilmaydi (go test -race).
func TestGatewayRelayKeepsOrderDuringDial(t *testing.T) {
	s := newStack(t)
	cookie := s.open(t, "s-1", "view")
	_, page := s.get(t, meshcentral.ViewerEntryPath(node), cookie)
	handle := strings.Split(strings.SplitN(page, "var authCookie = '", 2)[1], "'")[0]
	c, _, err := s.dial("/meshrelay.ashx?browser=1&p=2&nodeid=node%2F%2Fabc&id=abc&auth="+handle, cookie, s.origin)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.WriteMessage(websocket.TextMessage, []byte("2"))
	const frames = 300
	go func() {
		for i := range frames {
			c.WriteMessage(websocket.BinaryMessage, []byte{0, 6, 0, 6, byte(i >> 8), byte(i)})
			time.Sleep(time.Millisecond)
		}
	}()
	c.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, first, err := c.ReadMessage(); err != nil || string(first) != "2" {
		t.Fatalf("birinchi kadr: %q %v", first, err)
	}
	for i := range frames {
		_, data, err := c.ReadMessage()
		if err != nil {
			t.Fatalf("%d: %v", i, err)
		}
		if got := int(data[4])<<8 | int(data[5]); got != i {
			t.Fatalf("tartib buzildi: %d o‘rnida %d", i, got)
		}
	}
}

// Drop (commit bo‘lgan yopilish ishorasi) sessiyani ushlagan nusxada principal’ni ham fonda o‘chiradi: outbox egasi boshqa
// nusxa bo‘lsa ham registry o‘smaydi; revoke xato bersa sessiya qoladi va keyingi Close qayta urinadi.
func TestDropRevokesInBackground(t *testing.T) {
	up := &gateway.FakeUpstream{}
	failed := make(chan string, 4)
	gw := gateway.New(gateway.Options{Upstream: up, PublicOrigin: "https://gw.example", OnEvent: func(e gateway.Event) {
		if e.Type == "upstream_error" {
			failed <- e.SessionID
		}
	}})
	for _, id := range []string{"a", "b"} {
		if err := gw.Open(t.Context(), gateway.DesktopRequest{SessionID: id}); err != nil {
			t.Fatal(err)
		}
	}
	up.Session("b").RevokeFailures = 1
	gw.Drop("a")
	gw.Drop("b")
	deadline := time.Now().Add(3 * time.Second)
	for up.Session("a").Revokes() != 1 || up.Session("b").Revokes() != 1 {
		if time.Now().After(deadline) {
			t.Fatalf("fon revoke: %d %d", up.Session("a").Revokes(), up.Session("b").Revokes())
		}
		time.Sleep(5 * time.Millisecond)
	}
	// Birinchi (xato) revoke butunlay tugasin: aks holda Close o‘sha jarayondagi revoke’ga qo‘shilib, uning xatosini olardi.
	select {
	case id := <-failed:
		if id != "b" {
			t.Fatal(id)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("b revoke xatosi xabar qilinmadi")
	}
	if gw.IsOpen("a") || gw.IsOpen("b") {
		t.Fatal("tashlangan sessiya ochiq")
	}
	// a o‘chirilgan: Close no‘l amal; b qayta uriniladi.
	if err := gw.Close(t.Context(), "a"); err != nil || up.Session("a").Revokes() != 1 {
		t.Fatal("a", err)
	}
	if err := gw.Close(t.Context(), "b"); err != nil || up.Session("b").Revokes() != 2 {
		t.Fatal("b", err, up.Session("b").Revokes())
	}
}

// Attach xatosidan keyingi tozalash so‘rov kontekstiga bog‘liq emas: javob qaytgach ham principal o‘chadi va soxta
// `context canceled` xatosi yozilmaydi.
func TestAttachFailureCleanupOutlivesRequest(t *testing.T) {
	up := &gateway.FakeUpstream{}
	events := make(chan gateway.Event, 16)
	gw := gateway.New(gateway.Options{Upstream: up, PublicOrigin: "https://gw.example", OnEvent: func(e gateway.Event) { events <- e }})
	server := httptest.NewServer(gw)
	defer server.Close()
	if err := gw.Open(t.Context(), gateway.DesktopRequest{SessionID: "a"}); err != nil {
		t.Fatal(err)
	}
	hold := make(chan struct{})
	up.Session("a").AttachError, up.Session("a").RevokeHold = errors.New("login rejected"), hold
	ticketURL, _, err := gw.IssueTicket("a")
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(ticketURL)
	res, err := server.Client().Get(server.URL + u.RequestURI())
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 502 {
		t.Fatalf("attach xatosi: %d", res.StatusCode)
	}
	time.Sleep(100 * time.Millisecond) // so‘rov konteksti shu orada bekor bo‘ladi, revoke esa hali kutmoqda
	close(hold)
	if err := gw.Close(t.Context(), "a"); err != nil || up.Session("a").Revokes() != 1 {
		t.Fatal(err, up.Session("a").Revokes())
	}
	var got []string
	for len(events) > 0 {
		e := <-events
		got = append(got, e.Type+":"+e.Message+e.Reason)
	}
	if want := "upstream_error:login rejected session_closed:attach_failed"; strings.Join(got, " ") != want {
		t.Fatalf("hodisalar: %v", got)
	}
}
