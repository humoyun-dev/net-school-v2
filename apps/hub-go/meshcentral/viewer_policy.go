package meshcentral

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"unicode/utf16"

	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// viewer-policy.ts: viewer sahifasi, statik fayllar, control.ashx va meshrelay.ashx uchun ruxsat ro‘yxati.

// CredentialHandles credential-handles.ts: brauzerga real MeshCentral cookie o‘rniga opaque handle beriladi; har tur uchun
// oxirgi 2 juftlik (yangilanish paytida oldingi handle hali ishlashi kerak).
type CredentialHandles struct {
	mu    sync.Mutex
	pairs map[string][][2]string // tur → [handle, real]
}

const keepHandles = 2

func (h *CredentialHandles) Remember(kind, real string) string {
	var b [24]byte
	rand.Read(b[:])
	handle := "nsh_" + base64.RawURLEncoding.EncodeToString(b[:])
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pairs == nil {
		h.pairs = map[string][][2]string{}
	}
	list := append(h.pairs[kind], [2]string{handle, real})
	if len(list) > keepHandles {
		list = list[len(list)-keepHandles:]
	}
	h.pairs[kind] = list
	return handle
}

func (h *CredentialHandles) Resolve(kind, handle string) (string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, p := range h.pairs[kind] {
		if p[0] == handle {
			return p[1], true
		}
	}
	return "", false
}

func (h *CredentialHandles) Reals() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []string
	for _, kind := range []string{"auth", "relay"} {
		for _, p := range h.pairs[kind] {
			out = append(out, p[1])
		}
	}
	return out
}

type viewerContext struct {
	nodeID, mode string
	handles      *CredentialHandles
}

// Sabab log va hodisaga tushadi: uzunligi doim cheklangan.
func deny(reason string) gateway.RouteVerdict {
	if u := utf16.Encode([]rune(reason)); len(u) > 64 {
		reason = string(utf16.Decode(u[:64]))
	}
	return gateway.RouteVerdict{Reason: reason}
}

func denyFrame(reason string) gateway.FrameVerdict {
	return gateway.FrameVerdict{Reason: deny(reason).Reason}
}

func okFrame(data []byte) gateway.FrameVerdict { return gateway.FrameVerdict{OK: true, Data: data} }

var (
	staticPrefixes = []string{"/scripts/", "/styles/", "/images/", "/sounds/"}
	staticFiles    = map[string]bool{"/favicon.ico": true, "/manifest.json": true, "/logo.png": true}
	staticPath     = regexp.MustCompile(`^/(?:scripts|styles|images|sounds)/[A-Za-z0-9._~@-]+(?:/[A-Za-z0-9._~@-]+)*$`)
	cacheBuster    = regexp.MustCompile(`^\?[0-9a-fA-F]{1,64}$`)
	hidePattern    = regexp.MustCompile(`^\d{1,4}$`)
	tunnelID       = regexp.MustCompile(`^[0-9a-z]{1,16}$`)
	unsafePath     = regexp.MustCompile(`(?i)(?:\.\.|//|\\|%2e|%2f|%5c)`)
	entryNode      = regexp.MustCompile(`^node/[^/]*/(.+)$`)
)

const (
	tunnelPrefix   = "*/meshrelay.ashx?"
	maxResponseID  = 128
	maxNodesFilter = 256
)

// EntryNodeKey upstream sahifa `gotonode` ni 'node/' + domain + '/' + qiymat deb qidiradi: "node//" prefiksisiz qism.
func EntryNodeKey(nodeID string) string {
	if m := entryNode.FindStringSubmatch(nodeID); m != nil {
		return m[1]
	}
	return nodeID
}

// Sahifaning parseUriArgs’i '%' bor qiymatni tashlab yuboradi: node id’dagi '$' va '@' kodlanmaydi.
func encodeNodeKey(nodeID string) string {
	return strings.NewReplacer("%24", "$", "%40", "@").Replace(encodeURIComponent(EntryNodeKey(nodeID)))
}

func ViewerEntryPath(nodeID string) string {
	return "/?gotonode=" + encodeNodeKey(nodeID) + "&viewmode=11&hide=31"
}

// searchParams WHATWG URLSearchParams (application/x-www-form-urlencoded) tartibli o‘quvchisi.
func searchParams(query string) [][2]string {
	var out [][2]string
	for _, seq := range strings.Split(query, "&") {
		if seq == "" {
			continue
		}
		name, value, _ := strings.Cut(seq, "=")
		out = append(out, [2]string{formDecode(name), formDecode(value)})
	}
	return out
}

// formDecode `+` bo‘shliq, yaroqli `%XX` bayt, yaroqsiz foiz o‘zicha; natija UTF-8 (yaroqsiz bayt U+FFFD).
func formDecode(s string) string {
	s = strings.ReplaceAll(s, "+", " ")
	var b []byte
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) && isHexByte(s[i+1]) && isHexByte(s[i+2]) {
			v, _ := url.PathUnescape(s[i : i+3])
			b = append(b, v[0])
			i += 2
			continue
		}
		b = append(b, s[i])
	}
	return strings.ToValidUTF8(string(b), "�")
}

func isHexByte(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

// hasExactKeys kalitlar aynan keys to‘plami va har biri bir marta.
func hasExactKeys(params [][2]string, keys ...string) bool {
	if len(params) != len(keys) {
		return false
	}
	for _, k := range keys {
		n := 0
		for _, p := range params {
			if p[0] == k {
				n++
			}
		}
		if n != 1 {
			return false
		}
	}
	return true
}

func param(params [][2]string, key string) string {
	for _, p := range params {
		if p[0] == key {
			return p[1]
		}
	}
	return ""
}

func routeViewerHTTP(method string, t gateway.Target, ctx *viewerContext) gateway.RouteVerdict {
	if method != "GET" && method != "HEAD" {
		return deny("method")
	}
	if unsafePath.MatchString(t.Path) {
		return deny("path")
	}
	if t.Path == "/" {
		params := searchParams(t.RawQuery)
		if !hasExactKeys(params, "gotonode", "viewmode", "hide") {
			return deny("entry_query")
		}
		hide := param(params, "hide")
		switch {
		case param(params, "gotonode") != EntryNodeKey(ctx.nodeID):
			return deny("entry_node")
		case param(params, "viewmode") != "11":
			return deny("entry_viewmode")
		case !hidePattern.MatchString(hide):
			return deny("entry_hide")
		}
		return gateway.RouteVerdict{OK: true, UpstreamPath: "/?gotonode=" + encodeNodeKey(ctx.nodeID) + "&viewmode=11&hide=" + hide}
	}
	isStatic := staticFiles[t.Path]
	for _, p := range staticPrefixes {
		isStatic = isStatic || strings.HasPrefix(t.Path, p) && staticPath.MatchString(t.Path)
	}
	if !isStatic {
		return deny("route")
	}
	search := ""
	if t.RawQuery != "" {
		search = "?" + t.RawQuery
	}
	if search != "" && !cacheBuster.MatchString(search) {
		return deny("static_query")
	}
	return gateway.RouteVerdict{OK: true, UpstreamPath: t.Path + search}
}

func routeViewerWS(t gateway.Target, ctx *viewerContext) gateway.WSVerdict {
	if unsafePath.MatchString(t.Path) {
		return gateway.WSVerdict{RouteVerdict: deny("path")}
	}
	if t.Path == "/control.ashx" {
		if t.RawQuery != "" {
			return gateway.WSVerdict{RouteVerdict: deny("control_query")}
		}
		return gateway.WSVerdict{RouteVerdict: gateway.RouteVerdict{OK: true, UpstreamPath: "/control.ashx"}, Filter: controlFilter(ctx)}
	}
	if t.Path != "/meshrelay.ashx" {
		return gateway.WSVerdict{RouteVerdict: deny("route")}
	}
	params := searchParams(t.RawQuery)
	reason := ""
	id := param(params, "id")
	real, known := ctx.handles.Resolve("auth", param(params, "auth"))
	switch {
	case !hasExactKeys(params, "browser", "p", "nodeid", "id", "auth"):
		reason = "relay_query"
	case param(params, "browser") != "1":
		reason = "relay_browser"
	case param(params, "p") != "2":
		reason = "relay_protocol"
	case param(params, "nodeid") != ctx.nodeID:
		reason = "relay_node"
	case !tunnelID.MatchString(id):
		reason = "relay_id"
	case !known:
		reason = "relay_auth"
	}
	if reason != "" {
		return gateway.WSVerdict{RouteVerdict: deny(reason)}
	}
	query := "browser=1&p=2&nodeid=" + encodeURIComponent(ctx.nodeID) + "&id=" + id + "&auth=" + encodeURIComponent(real)
	return gateway.WSVerdict{RouteVerdict: gateway.RouteVerdict{OK: true, UpstreamPath: "/meshrelay.ashx?" + query}, Filter: relayFilter(ctx.mode)}
}

func controlFilter(ctx *viewerContext) gateway.FrameFilter {
	return func(direction string, data []byte, binary bool) gateway.FrameVerdict {
		if binary {
			return denyFrame("control_binary")
		}
		if direction == "up" {
			return filterControlUp(string(data), ctx)
		}
		return filterControlDown(string(data), ctx)
	}
}

// relayFilter agent protokolni birinchi ma’lumot kadridan tanlaydi (meshcore.js parseInt), shuning uchun '2' dan oldin faqat
// options/lock va aynan '2' o‘tadi. Pastga: o‘zgarishsiz.
func relayFilter(mode string) gateway.FrameFilter {
	var mu sync.Mutex // shlyuz yuqoriga bitta goroutine’dan uzatadi; holat baribir himoyalangan
	desktop := false
	return func(direction string, data []byte, binary bool) gateway.FrameVerdict {
		if direction == "down" {
			return okFrame(data)
		}
		mu.Lock()
		defer mu.Unlock()
		if binary {
			if desktop {
				return filterDesktopBinary(data, mode)
			}
			return denyFrame("relay_protocol")
		}
		if string(data) == "2" {
			if desktop {
				return denyFrame("relay_protocol")
			}
			desktop = true
			return okFrame(data)
		}
		return filterRelayText(string(data), data, mode, desktop)
	}
}

func parseObject(text string) *jsonord.Obj {
	v, err := jsonord.Parse([]byte(text))
	if err != nil {
		return nil
	}
	o, _ := v.(*jsonord.Obj)
	return o
}

func stringify(o *jsonord.Obj) []byte {
	b, _ := jsonord.Marshal(o)
	return b
}

// keysMatch kalitlar required + ixtiyoriy optional dan iborat bo‘lishi shart.
func keysMatch(f *jsonord.Obj, required []string, optional ...string) bool {
	for _, k := range required {
		if !f.Has(k) {
			return false
		}
	}
	for _, k := range f.Keys() {
		if !contains(required, k) && !contains(optional, k) {
			return false
		}
	}
	return true
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func jsLen(s string) int { return len(utf16.Encode([]rune(s))) }

func validResponseID(f *jsonord.Obj) bool {
	if !f.Has("responseid") {
		return true
	}
	id, ok := f.Get("responseid").(string)
	return ok && jsLen(id) <= maxResponseID
}

var (
	plainActions = []string{"ping", "pong", "authcookie", "usergroups", "meshes", "loginTokens", "files"}
	nodeActions  = []string{"powertimeline", "lastconnect", "getsysinfo", "getnetworkinfo", "deviceShares"}
)

// validNodesRequest brauzerning `nodes` so‘rovi: id bo‘sh yoki sessiya node’i, skip >= 0 butun son, filter qisqa matn.
func validNodesRequest(f *jsonord.Obj, ctx *viewerContext) bool {
	if !keysMatch(f, []string{"action"}, "responseid", "id", "skip", "filter") || !validResponseID(f) {
		return false
	}
	if f.Has("id") {
		if id, ok := f.Get("id").(string); !ok || id != "" && id != ctx.nodeID {
			return false
		}
	}
	if f.Has("skip") {
		if skip, ok := f.Get("skip").(float64); !ok || skip != float64(int64(skip)) || skip < 0 {
			return false
		}
	}
	if f.Has("filter") {
		if filter, ok := f.Get("filter").(string); !ok || jsLen(filter) > maxNodesFilter {
			return false
		}
	}
	return true
}

func filterControlUp(text string, ctx *viewerContext) gateway.FrameVerdict {
	f := parseObject(text)
	if f == nil {
		return denyFrame("not_object")
	}
	action, ok := f.Get("action").(string)
	if !ok {
		return denyFrame("action:")
	}
	if action == "msg" {
		return filterMsg(f, ctx)
	}
	known := contains(plainActions, action) || contains(nodeActions, action) || action == "nodes" || action == "getNotes"
	// Sababda faqat ruxsat etilgan nom; boshqasi (hujumchi matni) `<other>`.
	reason := "action:<other>"
	if known {
		reason = "action:" + action
	}
	pass := false
	switch {
	case contains(plainActions, action):
		pass = keysMatch(f, []string{"action"}, "responseid") && validResponseID(f)
	case action == "nodes":
		pass = validNodesRequest(f, ctx)
	case contains(nodeActions, action):
		pass = keysMatch(f, []string{"action", "nodeid"}, "responseid") && validResponseID(f) && f.Get("nodeid") == ctx.nodeID
	case action == "getNotes":
		pass = keysMatch(f, []string{"action", "id"}, "responseid") && validResponseID(f) && f.Get("id") == ctx.nodeID
	}
	if pass {
		return okFrame([]byte(text))
	}
	return denyFrame(reason)
}

// filterMsg faqat userSessions so‘rovi yoki TCP/UDP’siz, node’ga bog‘langan relay tunnel; rauth handle real qiymatga almashadi.
func filterMsg(f *jsonord.Obj, ctx *viewerContext) gateway.FrameVerdict {
	kind := f.Get("type")
	// Windows’da Connect avval agentdan foydalanuvchi sessiyalarini so‘raydi (faqat ro‘yxat; javob tsid tanlashga ketadi).
	if kind == "userSessions" {
		if keysMatch(f, []string{"action", "type", "nodeid"}) && f.Get("nodeid") == ctx.nodeID {
			return okFrame(stringify(f))
		}
		return denyFrame("msg:userSessions")
	}
	if kind != "tunnel" {
		return denyFrame("msg:<other>")
	}
	fail := denyFrame("msg:tunnel")
	if !keysMatch(f, []string{"action", "type", "nodeid", "value", "usage"}) || f.Get("nodeid") != ctx.nodeID || f.Get("usage") != float64(2) {
		return fail
	}
	value, ok := f.Get("value").(string)
	query, prefixed := strings.CutPrefix(value, tunnelPrefix)
	if !ok || !prefixed {
		return fail
	}
	segments := strings.Split(query, "&")
	params := searchParams(query)
	if len(segments) != 4 || !hasExactKeys(params, "p", "nodeid", "id", "rauth") || param(params, "p") != "2" ||
		param(params, "nodeid") != ctx.nodeID || !tunnelID.MatchString(param(params, "id")) {
		return fail
	}
	real, known := ctx.handles.Resolve("relay", param(params, "rauth"))
	if !known {
		return fail
	}
	// Tartib va format saqlanadi, faqat rauth qiymati almashadi.
	for i, segment := range segments {
		for _, p := range searchParams(segment) {
			if p[0] == "rauth" {
				segments[i] = "rauth=" + real
				break
			}
		}
	}
	out := f.Clone()
	out.Set("value", tunnelPrefix+strings.Join(segments, "&"))
	return okFrame(stringify(out))
}

func filterControlDown(text string, ctx *viewerContext) gateway.FrameVerdict {
	f := parseObject(text)
	out := []byte(text)
	if f != nil && f.Get("action") == "authcookie" {
		for _, fk := range [][2]string{{"cookie", "auth"}, {"rcookie", "relay"}} {
			if !f.Has(fk[0]) {
				continue
			}
			real, ok := f.Get(fk[0]).(string)
			if !ok || real == "" {
				return denyFrame("invalid_authcookie")
			}
			f.Set(fk[0], ctx.handles.Remember(fk[1], real))
		}
		out = stringify(f)
	}
	// JSON escape (\u...) orqali yashirilgan qiymatni ham ushlash uchun normalizatsiya qilingan matn ham tekshiriladi.
	normalized := out
	if f != nil {
		normalized = stringify(f)
	}
	for _, real := range ctx.handles.Reals() {
		if real != "" && (strings.Contains(string(out), real) || strings.Contains(string(normalized), real)) {
			return denyFrame("credential_leak")
		}
	}
	return okFrame(out)
}

// ViewOnlyInputCommands ko‘rish rejimida agent tomoni ham rad etadigan desktop kiritish buyruqlari (klaviatura, sichqoncha, ...).
var ViewOnlyInputCommands = map[uint16]bool{1: true, 2: true, 10: true, 12: true, 85: true, 87: true}

const lockChannel = "102938"

// filterRelayText relay matn kadrlari: '{' bilan boshlanuvchi options yoki (faqat control) lock/autolock; qolgani rad.
func filterRelayText(text string, data []byte, mode string, desktop bool) gateway.FrameVerdict {
	// '{' bilan boshlanmagan matnni agent protokol raqami deb o‘qiydi.
	if !strings.HasPrefix(text, "{") {
		return denyFrame("relay_protocol")
	}
	f := parseObject(text)
	if f == nil {
		if desktop {
			return denyFrame("relay_text")
		}
		return denyFrame("relay_protocol")
	}
	if f.Get("type") == "options" {
		if mode == "control" || !f.Has("autolock") {
			return okFrame(data)
		}
		// Ko‘rish rejimida agentda autolock yoqilmasligi uchun kalit olib tashlanadi.
		f.Delete("autolock")
		return okFrame(stringify(f))
	}
	if mode == "control" && f.Get("ctrlChannel") == lockChannel {
		if t, ok := f.Get("type").(string); ok && (t == "lock" || t == "autolock") {
			return okFrame(data)
		}
	}
	return denyFrame("relay_text")
}

// filterDesktopBinary to‘g‘ri sarlavha (uzunlik mos, buyruq < 256); ko‘rish rejimida kiritish rad.
func filterDesktopBinary(data []byte, mode string) gateway.FrameVerdict {
	if len(data) < 4 || int(binary.BigEndian.Uint16(data[2:4])) != len(data) {
		return denyFrame("relay_malformed")
	}
	cmd := binary.BigEndian.Uint16(data[0:2])
	if cmd > 0xff {
		return denyFrame("relay_malformed")
	}
	if mode == "view" && ViewOnlyInputCommands[cmd] {
		return denyFrame("relay_input")
	}
	if cmd == compressionCommand {
		return boundedCompression(data)
	}
	return okFrame(data)
}

const (
	compressionCommand = 5
	viewQuality        = 75
	minScaling         = 128
	maxScaling         = 1024
	minFrameTimerMs    = 50
)

// boundedCompression cmd 5: tur (1 JPEG, 4 WebP), sifat, masshtab (1024 = 100%), kadr oralig‘i (ms). Upstream sahifasi
// sifat 40 yuboradi — matn xira, shuning uchun sifat shlyuzda qat’iy belgilanadi, qolgani chegaralanadi.
func boundedCompression(data []byte) gateway.FrameVerdict {
	if len(data) != 10 || data[4] != 1 && data[4] != 4 {
		return denyFrame("relay_malformed")
	}
	out := append([]byte(nil), data...)
	out[5] = viewQuality
	binary.BigEndian.PutUint16(out[6:], min(max(binary.BigEndian.Uint16(out[6:]), minScaling), maxScaling))
	binary.BigEndian.PutUint16(out[8:], max(binary.BigEndian.Uint16(out[8:]), minFrameTimerMs))
	return okFrame(out)
}

var (
	authLine   = regexp.MustCompile(`var authCookie = '([^']*)';`)
	relayLine  = regexp.MustCompile(`var authRelayCookie = '([^']*)';`)
	hostLine   = regexp.MustCompile(`var serverPublicNamePort = '([^']*)';`)
	publicHost = regexp.MustCompile(`^[A-Za-z0-9.-]+(?::\d{1,5})?$`)
)

func invalidPage(message string) error { return newError(CodeInvalidMessage, message) }

// singleValue har qator aynan bir marta va bo‘sh bo‘lmagan qiymat bilan bo‘lishi shart; qiymat va o‘rni qaytadi.
func singleValue(html string, pattern *regexp.Regexp, name string) ([]int, error) {
	matches := pattern.FindAllStringSubmatchIndex(html, -1)
	if len(matches) != 1 {
		return nil, invalidPage("Viewer page: " + name + " must appear exactly once")
	}
	if matches[0][3] == matches[0][2] {
		return nil, invalidPage("Viewer page: " + name + " is empty")
	}
	return matches[0], nil
}

// rewriteViewerHTML sahifadagi real cookie’lar opaque handle’ga, upstream host shlyuz hostiga almashtiriladi; panelOrigin
// berilsa panel ko‘prigi qo‘shiladi (viewer_embed.go).
func rewriteViewerHTML(html string, ctx *viewerContext, host, panelOrigin string) (string, error) {
	if !publicHost.MatchString(host) {
		return "", invalidPage("Viewer page: invalid public host")
	}
	for _, line := range []struct {
		re   *regexp.Regexp
		name string
	}{{authLine, "authCookie"}, {relayLine, "authRelayCookie"}, {hostLine, "serverPublicNamePort"}} {
		if _, err := singleValue(html, line.re, line.name); err != nil {
			return "", err
		}
	}
	replace := func(s string, re *regexp.Regexp, with func(real string) string) string {
		m := re.FindStringSubmatchIndex(s)
		return s[:m[0]] + with(s[m[2]:m[3]]) + s[m[1]:]
	}
	out := replace(html, authLine, func(real string) string { return "var authCookie = '" + ctx.handles.Remember("auth", real) + "';" })
	out = replace(out, relayLine, func(real string) string {
		return "var authRelayCookie = '" + ctx.handles.Remember("relay", real) + "';"
	})
	out = replace(out, hostLine, func(string) string { return "var serverPublicNamePort = '" + host + "';" })
	for _, real := range ctx.handles.Reals() {
		if real != "" && strings.Contains(out, real) {
			return "", invalidPage("Viewer page: credential left in page")
		}
	}
	if panelOrigin == "" {
		return out, nil
	}
	end := strings.LastIndex(out, "</body>")
	if end < 0 {
		return "", invalidPage("Viewer page: no </body> for the panel bridge")
	}
	embed, err := ViewerEmbedHTML(panelOrigin)
	if err != nil {
		return "", err
	}
	return out[:end] + embed + out[end:], nil
}
