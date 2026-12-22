//go:build contract

package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
)

// Sinov shlyuzi (faqat `-tags contract`): tests/contracts/harness/gateway.ts dagi RecordingSession kabi real kredensiallarni
// yozib oladi, shunda shlyuz sinovlari brauzerga hech biri chiqmaganini solishtira oladi.

type spyRequester struct {
	*meshcentral.Client
	mu    *sync.Mutex
	creds map[string]string // principal username → parol
}

func (s spyRequester) Request(ctx context.Context, action string, payload map[string]any, byTag bool) (json.RawMessage, error) {
	if action == "adduser" {
		user, _ := payload["username"].(string)
		pass, _ := payload["pass"].(string)
		s.mu.Lock()
		s.creds[user] = pass
		s.mu.Unlock()
	}
	return s.Client.Request(ctx, action, payload, byTag)
}

type recording struct {
	gateway.UpstreamSession
	mu          sync.Mutex
	cookie      string
	pages       []string
	controlDown []string
}

func (r *recording) Attach(ctx context.Context, ip string) error {
	if err := r.UpstreamSession.Attach(ctx, ip); err != nil {
		return err
	}
	h, err := r.UpstreamSession.RequestHeaders()
	r.mu.Lock()
	r.cookie = h["cookie"]
	r.mu.Unlock()
	return err
}

func (r *recording) RewriteHTML(t gateway.Target, html string) (string, error) {
	if t.Path == "/" {
		r.mu.Lock()
		r.pages = append(r.pages, html)
		r.mu.Unlock()
	}
	return r.UpstreamSession.RewriteHTML(t, html)
}

func (r *recording) RouteWS(t gateway.Target) gateway.WSVerdict {
	v := r.UpstreamSession.RouteWS(t)
	if !v.OK || t.Path != "/control.ashx" {
		return v
	}
	inner := v.Filter
	v.Filter = func(direction string, data []byte, binary bool) gateway.FrameVerdict {
		if direction == "down" && !binary {
			r.mu.Lock()
			r.controlDown = append(r.controlDown, string(data))
			r.mu.Unlock()
		}
		return inner(direction, data, binary)
	}
	return v
}

type recordingUpstream struct {
	inner    gateway.Upstream
	mu       sync.Mutex
	sessions map[string]*recording
}

func (u *recordingUpstream) Open(ctx context.Context, req gateway.DesktopRequest) (gateway.UpstreamSession, error) {
	s, err := u.inner.Open(ctx, req)
	if err != nil {
		return nil, err
	}
	r := &recording{UpstreamSession: s}
	u.mu.Lock()
	u.sessions[req.SessionID] = r
	u.mu.Unlock()
	return r, nil
}

type contractStack struct {
	gw     *gateway.Gateway
	server *http.Server
	up     *recordingUpstream
	spy    spyRequester
	offset atomic.Int64
}

var (
	stackMu sync.Mutex
	stack   *contractStack
)

// eventJSON types.ts GatewayEvent ko‘rinishi (faqat shu turning maydonlari).
func eventJSON(e gateway.Event) map[string]any {
	out := map[string]any{"type": e.Type}
	switch e.Type {
	case "ticket_rejected":
		out["reason"] = e.Reason
	case "route_denied":
		out["sessionId"], out["kind"], out["path"], out["reason"] = e.SessionID, e.Kind, e.Path, e.Reason
	case "frame_dropped":
		out["sessionId"], out["channel"], out["direction"], out["reason"] = e.SessionID, e.Channel, e.Direction, e.Reason
	case "upstream_error":
		out["sessionId"], out["message"] = e.SessionID, e.Message
	case "session_closed":
		out["sessionId"], out["reason"] = e.SessionID, e.Reason
	}
	return out
}

var cookiePair = regexp.MustCompile(`(?:^|;\s*)(xid(?:\.sig)?)=([^;]+)`)

func runGateway(call contractCall, client func(string) (*meshcentral.Client, error), write func(any)) (map[string]any, bool) {
	stackMu.Lock()
	s := stack
	stackMu.Unlock()
	switch call.Op {
	case "gatewayStart":
		c, err := client(call.Client)
		if err != nil {
			return reply(call.ID, nil, err), true
		}
		cert, err := tls.X509KeyPair([]byte(call.Cert), []byte(call.Key))
		if err != nil {
			return reply(call.ID, nil, err), true
		}
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return reply(call.ID, nil, err), true
		}
		port := ln.Addr().(*net.TCPAddr).Port
		public := "localhost:" + strconv.Itoa(port)
		s = &contractStack{spy: spyRequester{Client: c, mu: &sync.Mutex{}, creds: map[string]string{}}}
		s.up = &recordingUpstream{sessions: map[string]*recording{}, inner: &meshcentral.ViewerUpstream{Admin: s.spy,
			Endpoint: meshcentral.Endpoint{Origin: call.Origin, TLS: c.TLSConfig()}, PublicHost: public}}
		s.gw = gateway.New(gateway.Options{Upstream: s.up, UpstreamOrigin: call.Origin, UpstreamTLS: c.TLSConfig(),
			PublicOrigin: "https://" + public, FrameAncestor: call.FrameAncestor,
			Now:     func() time.Time { return time.Now().Add(time.Duration(s.offset.Load()) * time.Millisecond) },
			OnEvent: func(e gateway.Event) { write(map[string]any{"id": call.ID, "event": eventJSON(e)}) }})
		s.server = gatewayServer("", s.gw)
		s.server.TLSConfig.Certificates = []tls.Certificate{cert}
		go s.server.Serve(tls.NewListener(ln, s.server.TLSConfig))
		stackMu.Lock()
		stack = s
		stackMu.Unlock()
		return reply(call.ID, map[string]any{"port": port}, nil), true
	case "gatewayOpen", "gatewayClose", "gatewayClock", "gatewayCredentials", "viewerAttach", "gatewayStop":
		if s == nil {
			return reply(call.ID, nil, errors.New("gateway not started")), true
		}
	default:
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	switch call.Op {
	case "gatewayOpen":
		u := call.Upstream
		if err := s.gw.Open(ctx, gateway.DesktopRequest{SessionID: call.Session, ActorID: "u-1", Mode: call.Mode,
			InstanceID: u.InstanceID, DomainID: u.DomainID, NodeID: u.NodeID}); err != nil {
			return reply(call.ID, nil, err), true
		}
		raw, _, err := s.gw.IssueTicket(call.Session)
		if err != nil {
			return reply(call.ID, nil, err), true
		}
		parsed, _ := url.Parse(raw)
		return reply(call.ID, map[string]any{"ticket": parsed.Query().Get("ticket")}, nil), true
	case "gatewayClose":
		return reply(call.ID, nil, s.gw.Close(ctx, call.Session)), true
	case "gatewayClock":
		s.offset.Store(int64(call.OffsetMs))
		return reply(call.ID, nil, nil), true
	case "viewerAttach":
		s.up.mu.Lock()
		r := s.up.sessions[call.Session]
		s.up.mu.Unlock()
		if r == nil {
			return reply(call.ID, nil, errors.New("unknown session")), true
		}
		return reply(call.ID, nil, r.UpstreamSession.Attach(ctx, call.IP)), true
	case "gatewayCredentials":
		s.up.mu.Lock()
		r := s.up.sessions[call.Session]
		s.up.mu.Unlock()
		if r == nil {
			return reply(call.ID, nil, errors.New("unknown session")), true
		}
		username := meshcentral.SessionPrincipalPrefix + call.Session
		s.spy.mu.Lock()
		password := s.spy.creds[username]
		s.spy.mu.Unlock()
		r.mu.Lock()
		defer r.mu.Unlock()
		upstream := []string{}
		for _, m := range cookiePair.FindAllStringSubmatch(r.cookie, -1) {
			upstream = append(upstream, m[2])
		}
		page := []string{}
		if len(r.pages) > 0 {
			last := r.pages[len(r.pages)-1]
			for _, name := range []string{"authCookie", "authRelayCookie"} {
				if m := regexp.MustCompile(`var ` + name + ` = '([^']+)';`).FindStringSubmatch(last); m != nil {
					page = append(page, m[1])
				}
			}
		}
		control := []string{}
		for _, raw := range r.controlDown {
			var f map[string]any
			if json.Unmarshal([]byte(raw), &f) == nil && f["action"] == "authcookie" {
				for _, k := range []string{"cookie", "rcookie"} {
					if v, ok := f[k].(string); ok && v != "" {
						control = append(control, v)
					}
				}
			}
		}
		return reply(call.ID, map[string]any{"username": username, "password": password, "upstreamCookies": upstream,
			"pageCookies": page, "controlCookies": control}, nil), true
	case "gatewayStop":
		s.gw.Shutdown()
		s.server.Close()
		stackMu.Lock()
		stack = nil
		stackMu.Unlock()
		return reply(call.ID, nil, nil), true
	}
	return nil, false
}
