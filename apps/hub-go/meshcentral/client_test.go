package meshcentral

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
)

// fakeServer control.ashx’ning minimal o‘xshashi (fake-mesh-server.ts): x-meshauth tekshiradi, serverinfo yuboradi.
type fakeServer struct {
	srv      *httptest.Server
	silent   atomic.Bool
	mu       sync.Mutex
	conns    []*websocket.Conn
	handle   func(c *websocket.Conn, msg map[string]any)
	connects atomic.Int32
}

func startFake(t *testing.T) *fakeServer {
	f := &fakeServer{handle: func(*websocket.Conn, map[string]any) {}}
	up := websocket.Upgrader{}
	f.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		f.connects.Add(1)
		f.mu.Lock()
		f.conns = append(f.conns, c)
		f.mu.Unlock()
		parts := strings.Split(r.Header.Get("X-Meshauth"), ",")
		user, _ := base64.StdEncoding.DecodeString(parts[0])
		var pass []byte
		if len(parts) > 1 {
			pass, _ = base64.StdEncoding.DecodeString(parts[1])
		}
		if string(user) != "admin" || string(pass) != "secret" {
			c.WriteJSON(map[string]any{"action": "close", "cause": "noauth", "msg": "noauth-2d"})
			c.Close()
			return
		}
		if !f.silent.Load() {
			c.WriteJSON(map[string]any{"action": "serverinfo", "serverinfo": map[string]any{}})
		}
		for {
			var msg map[string]any
			if err := c.ReadJSON(&msg); err != nil {
				return
			}
			f.mu.Lock()
			h := f.handle
			f.mu.Unlock()
			h(c, msg)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeServer) setHandle(h func(c *websocket.Conn, msg map[string]any)) {
	f.mu.Lock()
	f.handle = h
	f.mu.Unlock()
}

func (f *fakeServer) ca() []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.srv.Certificate().Raw})
}

func (f *fakeServer) dropAll() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.conns {
		c.Close()
	}
	f.conns = nil
}

func (f *fakeServer) client(t *testing.T, mod func(*Options)) *Client {
	opts := Options{URL: "wss://" + strings.TrimPrefix(f.srv.URL, "https://") + "/control.ashx", Username: "admin", Password: "secret",
		CA: f.ca(), RequestTimeout: 500 * time.Millisecond, ReconnectMin: 20 * time.Millisecond, ReconnectMax: 100 * time.Millisecond,
		ConnectTimeout: 500 * time.Millisecond}
	if mod != nil {
		mod(&opts)
	}
	c, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func TestClientRequests(t *testing.T) {
	f := startFake(t)
	f.setHandle(func(c *websocket.Conn, msg map[string]any) {
		switch msg["action"] {
		case "nodes":
			c.WriteJSON(map[string]any{"action": "nodes", "responseid": msg["responseid"], "nodes": map[string]any{}})
		case "users":
			c.WriteJSON(map[string]any{"action": "users", "tag": msg["tag"], "users": []any{}})
		case "deleteuser":
			c.WriteJSON(map[string]any{"action": "deleteuser", "responseid": msg["responseid"], "result": "User does not exists"})
		}
	})
	c := f.client(t, nil)
	if _, err := c.Request(t.Context(), "nodes", nil, false); CodeOf(err) != CodeUnavailable {
		t.Fatalf("ulanmagan: %v", err)
	}
	if err := c.Connect(); err != nil || !c.Connected() {
		t.Fatal(err)
	}
	if msg, err := c.Request(t.Context(), "nodes", nil, false); err != nil || !strings.Contains(string(msg), `"nodes"`) {
		t.Fatalf("%s %v", msg, err)
	}
	if _, err := c.Request(t.Context(), "users", nil, true); err != nil {
		t.Fatal(err)
	}
	_, err := c.Request(t.Context(), "deleteuser", nil, false)
	if e, ok := err.(*Error); !ok || e.Code != CodeRejected || e.Detail != "User does not exists" || e.Message != "MeshCentral rejected deleteuser" {
		t.Fatalf("%#v", err)
	}
	if _, err := c.Request(t.Context(), "silence", nil, false); CodeOf(err) != CodeTimeout {
		t.Fatalf("timeout: %v", err)
	}
}

func TestClientConnectFailures(t *testing.T) {
	f := startFake(t)
	if err := f.client(t, func(o *Options) { o.Password = "wrong" }).Connect(); CodeOf(err) != CodeAuthFailed {
		t.Fatalf("parol: %v", err)
	}
	if err := f.client(t, func(o *Options) { o.CA = foreignCA(t) }).Connect(); CodeOf(err) != CodeTLSFailed {
		t.Fatalf("begona CA: %v", err)
	}
	f.silent.Store(true)
	if err := f.client(t, nil).Connect(); CodeOf(err) != CodeTimeout {
		t.Fatalf("osilgan server: %v", err)
	}
	if _, err := NewClient(Options{URL: "wss://x/control.ashx", CA: []byte("x")}); err == nil {
		t.Fatal("PEM’siz CA qabul qilindi")
	}
}

func TestClientReconnectsAndResyncs(t *testing.T) {
	f := startFake(t)
	f.setHandle(func(c *websocket.Conn, msg map[string]any) {
		if msg["action"] == "emit" {
			c.WriteJSON(map[string]any{"action": "event", "event": map[string]any{"action": "x"}})
		}
		c.WriteJSON(map[string]any{"action": msg["action"], "responseid": msg["responseid"]})
	})
	c := f.client(t, nil)
	var resyncs atomic.Int32
	off := c.OnResync(func() { resyncs.Add(1) })
	defer off()
	events := make(chan json.RawMessage, 1)
	c.OnMessage(func(m json.RawMessage) { events <- m })
	if err := c.Connect(); err != nil {
		t.Fatal(err)
	}
	f.dropAll()
	deadline := time.Now().Add(5 * time.Second)
	for resyncs.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("resync bo‘lmadi")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := c.Request(t.Context(), "ping", nil, false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Request(t.Context(), "emit", nil, false); err != nil {
		t.Fatal(err)
	}
	select {
	case <-events:
	case <-time.After(2 * time.Second):
		t.Fatal("hodisa kelmadi")
	}
}

// foreignCA httptest sertifikatidan boshqa o‘z-o‘zidan imzolangan CA (httptest serverlari bitta sertifikatni bo‘lishadi).
func foreignCA(t *testing.T) []byte {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "foreign"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// fakeRequester fake-requester.ts: yuborilgan so‘rovlarni yozadi, oldindan berilgan javoblarni qaytaradi.
type fakeRequester struct {
	sent    []map[string]any
	replies map[string]any // action → javob (map) yoki *Error
	msg     func(json.RawMessage)
	resync  func()
}

func (f *fakeRequester) Request(_ context.Context, action string, payload map[string]any, byTag bool) (json.RawMessage, error) {
	rec := map[string]any{"action": action, "byTag": byTag}
	for k, v := range payload {
		rec[k] = v
	}
	f.sent = append(f.sent, rec)
	switch r := f.replies[action].(type) {
	case *Error:
		return nil, r
	case nil:
		return json.RawMessage(`{"action":"` + action + `","result":"ok"}`), nil
	default:
		b, _ := json.Marshal(r)
		return b, nil
	}
}
func (f *fakeRequester) OnMessage(h func(json.RawMessage)) func() {
	f.msg = h
	return func() { f.msg = nil }
}
func (f *fakeRequester) OnResync(h func()) func() { f.resync = h; return func() { f.resync = nil } }

var scope = SiteScope{InstanceID: "mc-test", DomainID: ""}

func TestMapNodesOnline(t *testing.T) {
	list, err := MapNodes(json.RawMessage(`{"nodes":{"mesh//m1":[{"_id":"node//a","name":"on","conn":1,"agct":1798000000123,"pwr":1},{"_id":"node//b","name":"off"}]}}`), scope)
	if err != nil || len(list) != 2 || !list[0].AgentOnline || list[0].PowerState != "on" || list[0].AgentConnectedAt == nil ||
		*list[0].AgentConnectedAt != 1798000000123 || list[1].AgentConnectedAt != nil {
		t.Fatalf("%+v %v", list, err)
	}
}

func TestDeviceManagement(t *testing.T) {
	nodes, _ := os.ReadFile("testdata/nodes.json")
	var reply map[string]any
	json.Unmarshal(nodes, &reply)
	r := &fakeRequester{replies: map[string]any{"nodes": reply}}
	m := NewDeviceManagement(r, map[string]SiteScope{"site-a": scope})
	list, err := m.ListDevices(t.Context(), "site-a")
	if err != nil || len(list) != 1 || list[0].Name != "pc-01" || *list[0].Hostname != "pc-01.lan" || list[0].AgentOnline ||
		list[0].PowerState != "unknown" || list[0].ComputerName != nil || !strings.HasPrefix(list[0].MeshGroupID, "mesh//") {
		t.Fatalf("%+v %v", list, err)
	}
	if _, err := m.ListDevices(t.Context(), "nope"); CodeOf(err) != CodeScopeDenied {
		t.Fatal(err)
	}
	node := list[0].Upstream
	if res, err := m.ReconcileEnrollment(t.Context(), DeviceBinding{SiteID: "site-a", Upstream: node}); err != nil || res.Status != "bound" {
		t.Fatalf("%+v %v", res, err)
	}
	if res, _ := m.ReconcileEnrollment(t.Context(), DeviceBinding{SiteID: "site-a", Upstream: UpstreamRef{InstanceID: "mc-test", NodeID: "x"}}); res.Status != "node_not_found" {
		t.Fatal(res)
	}
	if _, err := m.ReconcileEnrollment(t.Context(), DeviceBinding{SiteID: "site-a", Upstream: UpstreamRef{InstanceID: "other"}}); CodeOf(err) != CodeScopeDenied {
		t.Fatal(err)
	}
	if res, err := m.RequestPowerAction(t.Context(), PowerRequest{SiteID: "site-a", Upstream: node, Type: "reboot"}); err != nil || !res.Accepted {
		t.Fatal(res, err)
	}
	last := r.sent[len(r.sent)-1]
	if last["action"] != "poweraction" || last["actiontype"] != 3 || last["nodeids"].([]string)[0] != FormatNodeID(node) {
		t.Fatalf("%v", last)
	}
	for text, want := range map[string]PowerResult{
		"Used 1 device(s)": {Accepted: true}, "No known MAC addresses for this device": {Reason: "wake_unsupported"},
		"No network information for this device": {Reason: "wake_unsupported"}, "Invalid nodeid": {Reason: "node_missing"},
	} {
		r.replies["wakedevices"] = &Error{Code: CodeRejected, Detail: text}
		if res, err := m.RequestPowerAction(t.Context(), PowerRequest{SiteID: "site-a", Upstream: node, Type: "wake"}); err != nil || res != want {
			t.Fatalf("%s: %+v %v", text, res, err)
		}
	}
	r.replies["wakedevices"] = &Error{Code: CodeRejected, Detail: "weird"}
	if _, err := m.RequestPowerAction(t.Context(), PowerRequest{SiteID: "site-a", Upstream: node, Type: "wake"}); CodeOf(err) != CodeInvalidMessage {
		t.Fatal(err)
	}
	r.replies["runcommands"] = &Error{Code: CodeRejected, Detail: "OK"}
	if err := m.ForcePowerAction(t.Context(), ForcedPowerRequest{SiteID: "site-a", Upstream: node, Type: "shutdown", Platform: "windows"}); err != nil {
		t.Fatal(err)
	}
	if last := r.sent[len(r.sent)-1]; last["cmds"] != "shutdown /s /f /t 0" || last["type"] != 1 || last["runAsUser"] != 0 {
		t.Fatalf("%v", last)
	}
	var got []DeviceEvent
	off := m.SubscribeDeviceEvents(func(e DeviceEvent) { got = append(got, e) })
	for _, name := range []string{"event-addnode.json", "event-changenode.json", "event-removenode.json"} {
		raw, _ := os.ReadFile("testdata/" + name)
		r.msg(raw)
	}
	r.msg(json.RawMessage(`{"action":"event","event":{"action":"nodeconnect","nodeid":"node//n1","conn":1,"pwr":1}}`))
	r.msg(json.RawMessage(`{"action":"event","event":{"action":"nodeconnect","nodeid":"node/dom/n1","conn":1}}`))
	r.msg(json.RawMessage(`garbage`))
	r.resync()
	off()
	types := []string{}
	for _, e := range got {
		types = append(types, e.Type)
	}
	if strings.Join(types, ",") != "device.added,device.changed,device.removed,device.connectivity,resync" || !got[3].AgentOnline || got[3].PowerState != "on" {
		t.Fatalf("%+v", got)
	}
}

func TestPrincipals(t *testing.T) {
	r := &fakeRequester{replies: map[string]any{}}
	p := Principals{Client: r}
	device := UpstreamRef{InstanceID: "mc", DomainID: "", NodeID: "abc"}
	pr, err := p.Create(t.Context(), device, "view", "Sess-1")
	if err != nil || pr.UserID != "user//ns-sess-sess-1" || pr.Username != "ns-sess-Sess-1" || pr.Rights != ViewRights || !strings.HasSuffix(pr.Password, "-Aa1") {
		t.Fatalf("%+v %v", pr, err)
	}
	if add := r.sent[0]; add["action"] != "adduser" || add["siteadmin"] != principalSiteRights || add["pass"] != pr.Password {
		t.Fatalf("%v", add)
	}
	if du := r.sent[1]; du["action"] != "adddeviceuser" || du["nodeid"] != "node//abc" || du["rights"] != ViewRights {
		t.Fatalf("%v", du)
	}
	if _, err := p.Create(t.Context(), device, "view", "bad/id"); err == nil {
		t.Fatal("yaroqsiz sessiya id")
	}
	r.replies["adddeviceuser"] = &Error{Code: CodeRejected, Detail: "no"}
	if _, err := p.Create(t.Context(), device, "control", "s2"); err == nil || r.sent[len(r.sent)-1]["action"] != "deleteuser" {
		t.Fatalf("yarim principal qoldi: %v", err)
	}
	r.replies["deleteuser"] = &Error{Code: CodeRejected, Detail: "User does not exists"}
	if err := p.Revoke(t.Context(), "user//x"); err != nil {
		t.Fatal(err)
	}
	r.replies["users"] = map[string]any{"users": []any{map[string]any{"_id": "user//ns-sess-a", "name": "ns-sess-A"},
		map[string]any{"_id": "user//admin", "name": "admin"}, map[string]any{"_id": "user//ns-sess-x", "name": "ns-sess-a/b"}}}
	list, err := p.ListSessionPrincipals(t.Context())
	if err != nil || len(list) != 1 || list[0] != (ListedPrincipal{UserID: "user//ns-sess-a", SessionID: "A"}) || r.sent[len(r.sent)-1]["byTag"] != true {
		t.Fatalf("%+v %v", list, err)
	}
	if ControlRights != 0x00c00e08 || ViewRights != 0x00c00f08 {
		t.Fatalf("huquqlar: %x %x", ControlRights, ViewRights)
	}
	if path, err := AgentDownloadPath("mesh//a$b@c", "arm64"); err != nil || path != "/meshagents?id=43&meshid=a%24b%40c&installflags=0" {
		t.Fatal(path, err)
	}
	if _, err := AgentDownloadPath("mesh/dom/x", "x64"); CodeOf(err) != CodeScopeDenied {
		t.Fatal(err)
	}
}

// Revoke jarayondagi loginni kutib qolmaydi: login konteksti bekor qilinadi va principal darhol o‘chiriladi.
func TestViewerRevokeCancelsLogin(t *testing.T) {
	r := &fakeRequester{replies: map[string]any{}}
	started := make(chan struct{})
	up := &ViewerUpstream{Admin: r, PublicHost: "gw:1", Login: func(ctx context.Context, _ Endpoint, _, _, _ string) (*CookieJar, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	s, err := up.Open(t.Context(), gatewayRequest("s1"))
	if err != nil {
		t.Fatal(err)
	}
	attached := make(chan error, 1)
	go func() { attached <- s.Attach(context.Background(), "10.0.0.1") }()
	<-started
	at := time.Now()
	if err := s.Revoke(t.Context()); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(at); took > time.Second {
		t.Fatalf("revoke login’ni kutdi: %v", took)
	}
	if last := r.sent[len(r.sent)-1]; last["action"] != "deleteuser" {
		t.Fatalf("%v", last)
	}
	if err := <-attached; err == nil {
		t.Fatal("bekor qilingan login muvaffaqiyat")
	}
}

func gatewayRequest(id string) gateway.DesktopRequest {
	return gateway.DesktopRequest{SessionID: id, Mode: "view", NodeID: "abc"}
}
