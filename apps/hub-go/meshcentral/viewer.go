package meshcentral

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// CookieJar cookie-jar.ts: nom bo‘yicha oxirgi qiymat; atributlar e’tiborsiz, muddati o‘tganlari o‘chiriladi.
type CookieJar struct {
	names  []string
	values map[string]string
}

func (j *CookieJar) Absorb(setCookie []string) {
	if j.values == nil {
		j.values = map[string]string{}
	}
	for _, line := range setCookie {
		parts := strings.Split(line, ";")
		pair := parts[0]
		eq := strings.Index(pair, "=")
		if eq <= 0 {
			continue
		}
		name := httpx.JSTrim(pair[:eq])
		if name == "" {
			continue
		}
		_, had := j.values[name]
		if expired(parts[1:]) {
			if had {
				delete(j.values, name)
				for i, n := range j.names {
					if n == name {
						j.names = append(j.names[:i], j.names[i+1:]...)
						break
					}
				}
			}
			continue
		}
		if !had {
			j.names = append(j.names, name)
		}
		j.values[name] = httpx.JSTrim(pair[eq+1:])
	}
}

func (j *CookieJar) Header() string {
	out := make([]string, 0, len(j.names))
	for _, n := range j.names {
		out = append(out, n+"="+j.values[n])
	}
	return strings.Join(out, "; ")
}

func (j *CookieJar) Has(name string) bool { _, ok := j.values[name]; return ok }

func expired(attributes []string) bool {
	for _, a := range attributes {
		eq := strings.Index(a, "=")
		if eq < 0 {
			continue
		}
		key, value := strings.ToLower(httpx.JSTrim(a[:eq])), httpx.JSTrim(a[eq+1:])
		switch key {
		case "max-age":
			if n, ok := httpx.JSNumber(value); ok && n <= 0 {
				return true
			}
		case "expires":
			if at, err := http.ParseTime(value); err == nil && !at.After(time.Now()) {
				return true
			}
		}
	}
	return false
}

// Endpoint MeshCentral HTTPS manzili; TLS faqat berilgan CA bilan.
type Endpoint struct {
	Origin string // https://host:port
	TLS    *tls.Config
}

const (
	loginTimeout = 15 * time.Second
	maxLoginBody = 8 << 20
)

var authCookie = regexp.MustCompile(`var authCookie = '([^']+)';`)

// client redirect kuzatmaydi (Node https.request kabi), proksi muhit o‘zgaruvchilari ishlatilmaydi.
func (e Endpoint) client() *http.Client {
	return &http.Client{Timeout: loginTimeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{TLSClientConfig: e.TLS, DisableKeepAlives: true}}
}

func (e Endpoint) send(ctx context.Context, method, path string, header http.Header, body string) (int, []string, string, error) {
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimSuffix(e.Origin, "/")+path, strings.NewReader(body))
	if err != nil {
		return 0, nil, "", newError(CodeUnavailable, err.Error())
	}
	req.Header = header
	res, err := e.client().Do(req)
	if err != nil {
		return 0, nil, "", httpError(err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxLoginBody+1))
	if err != nil {
		return 0, nil, "", httpError(err)
	}
	if len(data) > maxLoginBody {
		return 0, nil, "", newError(CodeInvalidMessage, "Upstream response too large")
	}
	return res.StatusCode, res.Header.Values("Set-Cookie"), string(data), nil
}

func httpError(err error) error {
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return newError(CodeTimeout, "MeshCentral did not answer in time")
	}
	return classify(err, false)
}

// LoginPrincipal upstream-login.ts: server tomonida principal login (POST /login), so‘ng GET / da real authCookie borligi
// tekshiriladi. clientIP cookieIpCheck uchun sessiyani brauzer IP’siga bog‘laydi (X-Forwarded-For).
func LoginPrincipal(ctx context.Context, ep Endpoint, username, password, clientIP string) (*CookieJar, error) {
	jar := &CookieJar{}
	form := url.Values{"action": {"login"}, "username": {username}, "password": {password}}.Encode()
	_, cookies, _, err := ep.send(ctx, "POST", "/login", http.Header{"Content-Type": {"application/x-www-form-urlencoded"},
		"Content-Length": {strconv.Itoa(len(form))}, "X-Forwarded-For": {clientIP}}, form)
	if err != nil {
		return nil, err
	}
	jar.Absorb(cookies)
	status, cookies, body, err := ep.send(ctx, "GET", "/", http.Header{"Cookie": {jar.Header()}, "X-Forwarded-For": {clientIP}}, "")
	if err != nil {
		return nil, err
	}
	jar.Absorb(cookies)
	if status != 200 || !authCookie.MatchString(body) {
		return nil, newError(CodeAuthFailed, "MeshCentral rejected the principal login")
	}
	return jar, nil
}

// ViewerUpstream viewer-upstream.ts: har sessiya uchun alohida principal yaratadi; admin ulanishi faqat shu yerda.
type ViewerUpstream struct {
	Admin      Requester
	Endpoint   Endpoint
	PublicHost string // shlyuzning brauzer ko‘radigan host:port’i
	// PanelOrigin berilsa viewer sahifasiga panel ko‘prigi qo‘shiladi.
	PanelOrigin string
	// Login sinovda almashtiriladi; nil — LoginPrincipal.
	Login func(ctx context.Context, ep Endpoint, username, password, clientIP string) (*CookieJar, error)
}

func (u *ViewerUpstream) Open(ctx context.Context, req gateway.DesktopRequest) (gateway.UpstreamSession, error) {
	principals := Principals{Client: u.Admin}
	device := UpstreamRef{InstanceID: req.InstanceID, DomainID: req.DomainID, NodeID: req.NodeID}
	p, err := principals.Create(ctx, device, req.Mode, req.SessionID)
	if err != nil {
		return nil, err
	}
	login := u.Login
	if login == nil {
		login = LoginPrincipal
	}
	return &ViewerSession{principal: p, ctx: &viewerContext{nodeID: p.NodeID, mode: req.Mode, handles: &CredentialHandles{}},
		endpoint: u.Endpoint, publicHost: u.PublicHost, panelOrigin: u.PanelOrigin, principals: principals, login: login}, nil
}

type call struct {
	done chan struct{}
	err  error
}

// ViewerSession viewer-upstream.ts MeshCentralViewerSession.
type ViewerSession struct {
	principal   Principal
	ctx         *viewerContext
	endpoint    Endpoint
	publicHost  string
	panelOrigin string
	principals  Principals
	login       func(ctx context.Context, ep Endpoint, username, password, clientIP string) (*CookieJar, error)

	mu          sync.Mutex
	jar         *CookieJar
	clientIP    string
	loggedIn    *call
	cancelLogin context.CancelFunc
	// closed: Revoke chaqirilgach sessiya butunlay yopiq; deleted: deleteuser bajarilmoqda (xato bo‘lsa qayta uriniladi).
	closed  bool
	deleted *call
}

func (s *ViewerSession) EntryPath() string { return ViewerEntryPath(s.principal.NodeID) }

var errClosed = newError(CodeUnavailable, "Viewer session is closed")

// Attach birinchi chaqiruvda login; sessiya shu IP’ga bog‘lanadi, boshqa IP rad etiladi. Muvaffaqiyatsiz login keyingisini to‘smaydi.
func (s *ViewerSession) Attach(ctx context.Context, clientIP string) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errClosed
	}
	if s.clientIP != "" && s.clientIP != clientIP {
		s.mu.Unlock()
		return newError(CodeScopeDenied, "Viewer session is bound to another client IP")
	}
	if s.loggedIn == nil {
		s.clientIP = clientIP
		c := &call{done: make(chan struct{})}
		s.loggedIn = c
		loginCtx, cancel := context.WithCancel(context.Background())
		s.cancelLogin = cancel
		go func() {
			defer cancel()
			jar, err := s.login(loginCtx, s.endpoint, s.principal.Username, s.principal.Password, clientIP)
			s.mu.Lock()
			if err != nil {
				s.loggedIn, s.clientIP = nil, ""
			} else if !s.closed { // login davomida Revoke boshlangan bo‘lsa cookie saqlanmaydi
				s.jar = jar
			}
			s.mu.Unlock()
			c.err = err
			close(c.done)
		}()
	}
	c := s.loggedIn
	s.mu.Unlock()
	select {
	case <-c.done:
	case <-ctx.Done():
		return ctx.Err()
	}
	if c.err != nil {
		return c.err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errClosed
	}
	return nil
}

func (s *ViewerSession) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *ViewerSession) RouteHTTP(method string, t gateway.Target) gateway.RouteVerdict {
	if s.isClosed() {
		return deny("session_closed")
	}
	return routeViewerHTTP(method, t, s.ctx)
}

// RouteWS filtr shu ulanishga bog‘liq; sessiya yopilgach har kadr session_closed bilan rad etiladi.
func (s *ViewerSession) RouteWS(t gateway.Target) gateway.WSVerdict {
	if s.isClosed() {
		return gateway.WSVerdict{RouteVerdict: deny("session_closed")}
	}
	v := routeViewerWS(t, s.ctx)
	if !v.OK {
		return v
	}
	inner := v.Filter
	v.Filter = func(direction string, data []byte, binary bool) gateway.FrameVerdict {
		if s.isClosed() {
			return denyFrame("session_closed")
		}
		return inner(direction, data, binary)
	}
	return v
}

func (s *ViewerSession) RequestHeaders() (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return map[string]string{}, nil
	}
	if s.jar == nil || s.clientIP == "" {
		return nil, newError(CodeScopeDenied, "Viewer session is not attached")
	}
	return map[string]string{"cookie": s.jar.Header(), "x-forwarded-for": s.clientIP}, nil
}

func (s *ViewerSession) AbsorbSetCookie(values []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	if s.jar == nil {
		return newError(CodeScopeDenied, "Viewer session is not attached")
	}
	s.jar.Absorb(values)
	return nil
}

func (s *ViewerSession) RewriteHTML(t gateway.Target, html string) (string, error) {
	if s.isClosed() {
		return "", errClosed
	}
	if t.Path != "/" {
		return html, nil
	}
	return rewriteViewerHTML(html, s.ctx, s.publicHost, s.panelOrigin)
}

// Revoke birinchi chaqiruvdanoq sessiya butunlay yopiladi (deleteuser xato bersa ham); faqat deleteuser qayta uriniladi.
// Jarayondagi login bekor qilinadi: deleteuser uni kutib qolmaydi (kutish bekor qilingan HTTP so‘rov qaytguncha, login’ning
// 15 s so‘rov chegarasidan oshmaydi).
func (s *ViewerSession) Revoke(ctx context.Context) error {
	s.mu.Lock()
	s.closed, s.jar = true, nil
	if s.cancelLogin != nil {
		s.cancelLogin()
	}
	c := s.deleted
	if c == nil {
		c = &call{done: make(chan struct{})}
		s.deleted = c
		login := s.loggedIn
		go func() {
			if login != nil {
				<-login.done
			}
			s.mu.Lock()
			s.jar = nil
			s.mu.Unlock()
			rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			c.err = s.principals.Revoke(rctx, s.principal.UserID)
			cancel()
			if c.err != nil {
				s.mu.Lock()
				s.deleted = nil
				s.mu.Unlock()
			}
			close(c.done)
		}()
	}
	s.mu.Unlock()
	select {
	case <-c.done:
		return c.err
	case <-ctx.Done():
		return ctx.Err()
	}
}
