package gateway

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Cookie __Host- prefiksi: faqat Secure, Path=/ va domensiz.
const Cookie = "__Host-ns_rs"

func readCookie(h http.Header, name string) string {
	for _, part := range strings.Split(strings.Join(h.Values("Cookie"), "; "), ";") {
		eq := strings.Index(part, "=")
		if eq >= 0 && strings.TrimSpace(part[:eq]) == name {
			return strings.TrimSpace(part[eq+1:])
		}
	}
	return ""
}

// parseTarget so‘rov nishoni aynan bitta '/' bilan boshlanuvchi yo‘l bo‘lishi shart: '//host', '/\host' va absolyut shakl
// URL’ni boshqa hostga burib yuboradi. Qarorlar xom (dekodlanmagan) baytlar ustida.
func parseTarget(raw string) (Target, bool) {
	if len(raw) == 0 || raw[0] != '/' || len(raw) > 1 && (raw[1] == '/' || raw[1] == '\\') || strings.ContainsAny(raw, "#") {
		return Target{}, false
	}
	path, query, _ := strings.Cut(raw, "?")
	return Target{Path: path, RawQuery: query}, true
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return ""
	}
	return host
}

// reply ichki xato matni va upstream tafsilotlari brauzerga chiqmaydi.
func reply(w http.ResponseWriter, status int, text string, closeConnection bool) {
	body := text + "\n"
	h := w.Header()
	for k := range h {
		delete(h, k)
	}
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	if closeConnection {
		h.Set("Connection", "close")
	}
	w.WriteHeader(status)
	io.WriteString(w, body)
}

func isUpgrade(r *http.Request) bool {
	return r.Header.Get("Upgrade") != "" && connectionTokens(r.Header)["upgrade"]
}

// ServeHTTP server.ts handle va upgrade: /rs/redeem, cookie bo‘yicha proksi va WS.
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if p := recover(); p != nil {
			if p == http.ErrAbortHandler {
				panic(p)
			}
			reply(w, 500, "Internal Server Error", false)
		}
	}()
	t, ok := parseTarget(r.RequestURI)
	if isUpgrade(r) {
		switch s := g.byCookie(readCookie(r.Header, Cookie)); {
		case !ok:
			rejectUpgrade(w, 400)
		case s == nil:
			rejectUpgrade(w, 401)
		default:
			g.upgrade(w, r, t, s)
		}
		return
	}
	if !ok {
		reply(w, 400, "Bad Request", true)
		return
	}
	if r.Method == "GET" && t.Path == "/rs/redeem" {
		g.redeemTicket(w, r, t)
		return
	}
	s := g.byCookie(readCookie(r.Header, Cookie))
	if s == nil {
		reply(w, 401, "Unauthorized", false)
		return
	}
	g.proxy(w, r, t, s)
}

func (g *Gateway) redeemTicket(w http.ResponseWriter, r *http.Request, t Target) {
	values, _ := url.ParseQuery(t.RawQuery)
	id, failure := g.redeem(values.Get("ticket"))
	if failure != "" {
		g.emit(Event{Type: "ticket_rejected", Reason: failure})
		reply(w, 403, "Forbidden", false)
		return
	}
	// Yopilgan sessiyaning ticketi muddati tugamaguncha redeem bo‘ladi: sessiya yaratilmaydi.
	s := g.get(id)
	if s == nil || !g.IsOpen(id) {
		reply(w, 403, "Forbidden", false)
		return
	}
	ip := clientIP(r)
	if ip == "" {
		reply(w, 400, "Bad Request", false)
		return
	}
	if err := s.upstream.Attach(r.Context(), ip); err != nil {
		if !g.IsOpen(id) { // attach yopilish sababli yiqildi
			reply(w, 403, "Forbidden", false)
			return
		}
		g.emit(Event{Type: "upstream_error", SessionID: id, Message: err.Error()})
		go func() { // so‘rov konteksti javobdan keyin bekor bo‘ladi: tozalash undan mustaqil
			if err := g.closeSession(context.Background(), id); err != nil {
				g.emit(Event{Type: "upstream_error", SessionID: id, Message: err.Error()})
			}
		}()
		g.emit(Event{Type: "session_closed", SessionID: id, Reason: "attach_failed"})
		reply(w, 502, "Bad Gateway", false)
		return
	}
	value, ok := g.bindCookie(id)
	if !ok {
		reply(w, 403, "Forbidden", false) // attach paytida sessiya yopilgan
		return
	}
	if old := g.byCookie(readCookie(r.Header, Cookie)); old != nil && old.id != id {
		g.supersede(old)
	}
	h := w.Header()
	h.Set("Location", s.upstream.EntryPath())
	h["Set-Cookie"] = []string{Cookie + "=" + value + "; HttpOnly; Secure; SameSite=Strict; Path=/"}
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(http.StatusSeeOther)
}

// proxy server.ts proxy: faqat ruxsat ro‘yxatidagi GET/HEAD, tanasiz; kirish sahifasi HTML’i qayta yoziladi.
func (g *Gateway) proxy(w http.ResponseWriter, r *http.Request, t Target, s *session) {
	sent := false
	fail := func(message string, status int) {
		g.emit(Event{Type: "upstream_error", SessionID: s.id, Message: message})
		if sent {
			panic(http.ErrAbortHandler)
		}
		text := "Bad Gateway"
		if status == 504 {
			text = "Gateway Timeout"
		}
		reply(w, status, text, false)
	}
	ip := clientIP(r)
	if ip == "" {
		reply(w, 400, "Bad Request", false)
		return
	}
	// Upstream’ga hech qachon so‘rov tanasi yuborilmaydi: aks holda tana keep-alive ulanishda ikkinchi so‘rov bo‘lib o‘qilib,
	// RouteHTTP’dan o‘tib ketadi (request smuggling).
	if len(r.TransferEncoding) > 0 || r.ContentLength != 0 {
		reply(w, 400, "Bad Request", true)
		return
	}
	// Avval marshrut: yopiq sessiyaning RequestHeaders()i bo‘sh, so‘rov anonim ketib qolmasin.
	verdict := s.upstream.RouteHTTP(r.Method, t)
	if !verdict.OK {
		g.emit(Event{Type: "route_denied", SessionID: s.id, Kind: "http", Path: t.Path, Reason: verdict.Reason})
		reply(w, 403, "Forbidden", false)
		return
	}
	headers := sanitizeRequestHeaders(r.Header)
	extra, err := s.upstream.RequestHeaders()
	if err != nil {
		fail(err.Error(), 502)
		return
	}
	for k, v := range extra {
		headers[strings.ToLower(k)] = v
	}
	delete(headers, "content-length")
	delete(headers, "transfer-encoding")
	headers["x-forwarded-for"] = ip         // faqat shlyuz soketidan
	headers["accept-encoding"] = "identity" // HTML qayta yozish uchun siqilmagan tana kerak
	// Kirish sahifasi content-type’dan qat’i nazar qayta yoziladi (credential tozalash fail-open bo‘lmasin).
	isEntry := (r.Method == "GET" || r.Method == "HEAD") && t.Path == "/"

	up := g.upstreamURL()
	req, err := http.NewRequestWithContext(r.Context(), r.Method, up.Scheme+"://"+up.Host+verdict.UpstreamPath, nil)
	if err != nil {
		fail(err.Error(), 502)
		return
	}
	for k, v := range headers {
		req.Header[http.CanonicalHeaderKey(k)] = []string{v}
	}
	req.Host = up.Host
	res, err := g.transport.RoundTrip(req)
	if err != nil {
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			fail("Upstream timed out", 504)
		} else {
			fail(err.Error(), 502)
		}
		return
	}
	defer res.Body.Close()
	if cookies := res.Header.Values("Set-Cookie"); len(cookies) > 0 {
		if err := s.upstream.AbsorbSetCookie(cookies); err != nil {
			fail(err.Error(), 502)
			return
		}
	}
	out := sanitizeResponseHeaders(res.Header, g.opts.FrameAncestor)
	out.Set("X-Content-Type-Options", "nosniff")
	if res.ContentLength >= 0 && out.Get("Content-Length") == "" && r.Method != "HEAD" {
		out.Set("Content-Length", strconv.FormatInt(res.ContentLength, 10))
	}
	isHTML := strings.HasPrefix(strings.ToLower(strings.TrimSpace(res.Header.Get("Content-Type"))), "text/html")
	hasBody := r.Method != "HEAD" && res.StatusCode != 204 && res.StatusCode != 304
	if isEntry && !hasBody {
		out.Del("Content-Length") // HEAD: tana yo‘q, upstream uzunligi yo‘naltirilmaydi
	}
	if !((isHTML || isEntry) && hasBody) {
		copyHeader(w.Header(), out)
		w.WriteHeader(res.StatusCode)
		sent = true
		io.Copy(w, res.Body)
		return
	}
	// HTML: to‘liq yig‘iladi, qayta yoziladi, content-length qayta hisoblanadi; xom upstream tanasi hech qachon yuborilmaydi.
	if enc := res.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
		fail("Upstream HTML is encoded", 502)
		return
	}
	if res.ContentLength > maxHTMLBytes {
		fail("Upstream HTML exceeds the size limit", 502)
		return
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxHTMLBytes+1))
	if err != nil {
		fail(err.Error(), 502)
		return
	}
	if len(body) > maxHTMLBytes {
		fail("Upstream HTML exceeds the size limit", 502)
		return
	}
	html, err := s.upstream.RewriteHTML(t, string(body))
	if err != nil {
		fail(err.Error(), 502)
		return
	}
	out.Set("Content-Length", strconv.Itoa(len(html)))
	copyHeader(w.Header(), out)
	w.WriteHeader(res.StatusCode)
	io.WriteString(w, html)
}

func copyHeader(dst, src http.Header) {
	for k, v := range src {
		dst[k] = v
	}
}
