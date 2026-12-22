package meshcentral

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
)

type vectorVerdict struct {
	OK           bool    `json:"ok"`
	UpstreamPath *string `json:"upstreamPath"`
	Text         *string `json:"text"`
	Hex          *string `json:"hex"`
	Reason       string  `json:"reason"`
}

type policyVectors struct {
	Node    string                 `json:"node"`
	Handles map[string][][2]string `json:"handles"`
	HTTP    []struct {
		Method, Path, Query string
		Normalized          bool
		Verdict             vectorVerdict
	} `json:"http"`
	WS []struct {
		Path, Query string
		Normalized  bool
		Verdict     vectorVerdict
	} `json:"ws"`
	ControlUp []struct {
		Mode, Text string
		Verdict    vectorVerdict
	} `json:"controlUp"`
	ControlDown []struct {
		Text    string
		Verdict vectorVerdict
	} `json:"controlDown"`
	Relay []struct {
		Mode   string
		Frames []struct {
			Text, Hex, Dir string
			Verdict        vectorVerdict
		}
	} `json:"relay"`
}

func loadVectors(t *testing.T) policyVectors {
	raw, err := os.ReadFile("../../../tests/migration/viewer-policy-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v policyVectors
	if err := json.Unmarshal(raw, &v); err != nil || len(v.HTTP) == 0 || len(v.ControlUp) == 0 {
		t.Fatalf("vektorlar: %v", err)
	}
	return v
}

func (v policyVectors) ctx(mode string) *viewerContext {
	return &viewerContext{nodeID: v.Node, mode: mode, handles: &CredentialHandles{pairs: v.Handles}}
}

func checkRoute(t *testing.T, name string, got gateway.RouteVerdict, want vectorVerdict, normalized bool) {
	t.Helper()
	// WHATWG URL normallashtirgan yo‘lni Go xom holda ko‘radi: faqat rad etilgani solishtiriladi (fail closed).
	if got.OK != want.OK || !normalized && got.Reason != want.Reason || want.UpstreamPath != nil && got.UpstreamPath != *want.UpstreamPath {
		t.Errorf("%s: %+v, kutilgan %+v", name, got, want)
	}
}

func checkFrame(t *testing.T, name string, got gateway.FrameVerdict, want vectorVerdict) {
	t.Helper()
	ok := got.OK == want.OK && got.Reason == want.Reason
	if want.Text != nil {
		ok = ok && string(got.Data) == *want.Text
	}
	if want.Hex != nil {
		ok = ok && hex.EncodeToString(got.Data) == *want.Hex
	}
	if !ok {
		t.Errorf("%s: ok=%v data=%q reason=%q, kutilgan %+v", name, got.OK, got.Data, got.Reason, want)
	}
}

// Ruxsat ro‘yxati TS viewer-policy.ts bilan bir xil qaror beradi (scripts/migration/viewer-policy-vectors.ts).
func TestViewerPolicyVectors(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.HTTP {
		checkRoute(t, c.Method+" "+c.Path+"?"+c.Query, routeViewerHTTP(c.Method, gateway.Target{Path: c.Path, RawQuery: c.Query}, v.ctx("view")), c.Verdict, c.Normalized)
	}
	for _, c := range v.WS {
		got := routeViewerWS(gateway.Target{Path: c.Path, RawQuery: c.Query}, v.ctx("view"))
		checkRoute(t, "ws "+c.Path+"?"+c.Query, got.RouteVerdict, c.Verdict, c.Normalized)
		if got.OK && got.Filter == nil {
			t.Errorf("%s: filtr yo‘q", c.Path)
		}
	}
	for _, c := range v.ControlUp {
		checkFrame(t, c.Mode+" up "+c.Text, filterControlUp(c.Text, v.ctx(c.Mode)), c.Verdict)
	}
	for _, c := range v.ControlDown {
		checkFrame(t, "down "+c.Text, filterControlDown(c.Text, v.ctx("view")), c.Verdict)
	}
	for i, seq := range v.Relay {
		route := routeViewerWS(gateway.Target{Path: "/meshrelay.ashx", RawQuery: "browser=1&p=2&nodeid=node%2F%2Fabc&id=abc123&auth=nsh_auth1"}, v.ctx(seq.Mode))
		if !route.OK {
			t.Fatal(route.Reason)
		}
		for j, f := range seq.Frames {
			data, binary := []byte(f.Text), f.Hex != ""
			if binary {
				data, _ = hex.DecodeString(f.Hex)
			}
			dir := f.Dir
			if dir == "" {
				dir = "up"
			}
			checkFrame(t, seq.Mode+" relay "+strings.Repeat("·", i)+string(rune('a'+j)), route.Filter(dir, data, binary), f.Verdict)
		}
	}
}

func TestControlDownRewritesAuthCookie(t *testing.T) {
	ctx := &viewerContext{nodeID: "node//abc", mode: "view", handles: &CredentialHandles{}}
	got := filterControlDown(`{"action":"authcookie","cookie":"REAL1","rcookie":"REAL2","x":1}`, ctx)
	if !got.OK || strings.Contains(string(got.Data), "REAL") {
		t.Fatalf("%+v %s", got, got.Data)
	}
	var frame struct{ Action, Cookie, Rcookie string }
	json.Unmarshal(got.Data, &frame)
	if real, ok := ctx.handles.Resolve("auth", frame.Cookie); !ok || real != "REAL1" || !strings.HasPrefix(frame.Cookie, "nsh_") {
		t.Fatalf("auth handle: %s", got.Data)
	}
	if real, ok := ctx.handles.Resolve("relay", frame.Rcookie); !ok || real != "REAL2" {
		t.Fatalf("relay handle: %s", got.Data)
	}
	if !strings.HasPrefix(string(got.Data), `{"action":"authcookie","cookie":"nsh_`) || !strings.HasSuffix(string(got.Data), `,"x":1}`) {
		t.Fatalf("kalit tartibi: %s", got.Data)
	}
	// Uchinchi eslab qolish birinchisini siqib chiqaradi (oxirgi 2 juftlik).
	first := frame.Cookie
	ctx.handles.Remember("auth", "B")
	ctx.handles.Remember("auth", "C")
	if _, ok := ctx.handles.Resolve("auth", first); ok {
		t.Fatal("eski handle qoldi")
	}
	if leak := filterControlDown(`{"action":"x","y":"B"}`, ctx); leak.OK || leak.Reason != "credential_leak" {
		t.Fatalf("%+v", leak)
	}
}

func TestRewriteViewerHTML(t *testing.T) {
	page, err := os.ReadFile("testdata/viewer-page.html")
	if err != nil {
		t.Fatal(err)
	}
	real := authLine.FindStringSubmatch(string(page))[1]
	relay := relayLine.FindStringSubmatch(string(page))[1]
	ctx := &viewerContext{nodeID: "node//abc", mode: "view", handles: &CredentialHandles{}}
	out, err := rewriteViewerHTML(string(page), ctx, "gw.test:9443", "https://panel.example")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, real) || strings.Contains(out, relay) || !strings.Contains(out, "var serverPublicNamePort = 'gw.test:9443';") {
		t.Fatal("qayta yozilmadi")
	}
	embed, _ := os.ReadFile("testdata/viewer-embed.html")
	if !strings.Contains(out, string(embed)+"</body>") {
		t.Fatal("ko‘prik </body> oldida emas")
	}
	for _, bad := range []string{strings.Replace(string(page), "var authCookie", "var x", 1), string(page) + "var authCookie = 'two';",
		strings.Replace(string(page), real, "", 1)} {
		if _, err := rewriteViewerHTML(bad, ctx, "gw.test:9443", ""); CodeOf(err) != CodeInvalidMessage {
			t.Fatalf("buzilgan sahifa qabul qilindi: %v", err)
		}
	}
	if _, err := rewriteViewerHTML(string(page), ctx, "gw.test/x", ""); err == nil {
		t.Fatal("yaroqsiz host")
	}
	if _, err := ViewerEmbedHTML("http://panel"); err == nil {
		t.Fatal("http panel origin")
	}
}

// Ko‘prik skripti viewer-embed.ts natijasi bilan bir xil (testdata TS’dan olingan).
func TestViewerEmbedMatchesTS(t *testing.T) {
	want, _ := os.ReadFile("testdata/viewer-embed.html")
	got, err := ViewerEmbedHTML("https://panel.example")
	if err != nil || got != string(want) {
		t.Fatalf("farq: %v", err)
	}
}

func TestEntryPath(t *testing.T) {
	for node, want := range map[string]string{
		"node//abc":       "/?gotonode=abc&viewmode=11&hide=31",
		"node//a@b$c":     "/?gotonode=a@b$c&viewmode=11&hide=31",
		"node/dom1/a@b$c": "/?gotonode=a@b$c&viewmode=11&hide=31",
		"node//a b+c":     "/?gotonode=a%20b%2Bc&viewmode=11&hide=31",
	} {
		if got := ViewerEntryPath(node); got != want {
			t.Errorf("%s: %s", node, got)
		}
	}
}

func TestCookieJar(t *testing.T) {
	j := &CookieJar{}
	j.Absorb([]string{"xid=1; path=/; httponly", "xid.sig=2", "bad", "=x", "gone=1"})
	j.Absorb([]string{"xid=3", "gone=; Max-Age=0", "old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT"})
	if got := j.Header(); got != "xid=3; xid.sig=2" || !j.Has("xid") || j.Has("gone") {
		t.Fatalf("%q", got)
	}
}
