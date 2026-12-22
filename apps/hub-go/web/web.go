// Package web yig‘ilgan React panelni (apps/web/dist) beradi: NestJS `static-web.ts` (Express static + `send@1`) ning nusxasi.
// Sarlavhalar, kesh qoidalari, xato javoblari va yo‘lni tekshirish Nest bilan baytma-bayt bir xil bo‘lishi kerak
// (`apps/api/test/migration/go-web.e2e.ts` ikkalasini yonma-yon solishtiradi).
package web

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Config Dir ichida index.html bo‘lishi shart (Nest: WEB_DIST_DIR). GatewayOrigin bo‘sh bo‘lsa CSP `frame-src 'none'`.
type Config struct {
	Dir, GatewayOrigin string
}

// CSP Nest `webCsp`. styleNonce bo‘sh bo‘lsa `style-src 'self'` (aktivlar), aks holda sahifa nonce’i bilan.
func CSP(gatewayOrigin, styleNonce string) string {
	style := "style-src 'self'"
	if styleNonce != "" {
		style = "style-src 'self' 'nonce-" + styleNonce + "'"
	}
	frame := "'none'"
	if gatewayOrigin != "" {
		frame = gatewayOrigin
	}
	return strings.Join([]string{
		"default-src 'self'",
		"script-src 'self'",
		style,
		"img-src 'self' blob: data:",
		"media-src 'self' blob:",
		"connect-src 'self'",
		"frame-src " + frame,
		"frame-ancestors 'none'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
	}, "; ")
}

type handler struct {
	cfg   Config
	root  string
	index string
	next  http.Handler
}

// assetTimeout Node’da yozish taymauti yo‘q; katta paketni sekin tarmoqda 10 soniyalik server chegarasi kesmasin.
const assetTimeout = 5 * time.Minute

// New next: Go ko‘chirgan yo‘llar va NestJS’ga uzatish. Panel faqat GET/HEAD uchun, `/api` va WebSocket upgrade’dan tashqari.
func New(cfg Config, next http.Handler) (http.Handler, error) {
	root, err := filepath.Abs(cfg.Dir)
	if err != nil {
		return nil, err
	}
	index, err := os.ReadFile(filepath.Join(root, "index.html"))
	if err != nil {
		return nil, errors.New("WEB_DIST_DIR must contain index.html")
	}
	return &handler{cfg: cfg, root: root, index: string(index), next: next}, nil
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Nest `req.path`: xom (dekodlanmagan) yo‘l. `/api` va `/api/...` hech qachon panelga tushmaydi (JSON 404 qoladi).
	raw := r.URL.EscapedPath()
	if !Serves(r) {
		h.next.ServeHTTP(w, r)
		return
	}
	w.Header().Set(httpx.CorrelationHeader, httpx.CorrelationID(r.Header))
	if !httpx.CheckBody(w, r) {
		return
	}
	if strings.HasPrefix(raw, "/assets/") {
		h.asset(w, r, raw)
		return
	}
	h.page(w, r)
}

// Serves panel so‘rovga o‘zi javob beradimi: faqat GET/HEAD, `/api` va WebSocket upgrade’dan tashqari.
func Serves(r *http.Request) bool {
	raw := r.URL.EscapedPath()
	return (r.Method == http.MethodGet || r.Method == http.MethodHead) && raw != "/api" && !strings.HasPrefix(raw, "/api/") && !isUpgrade(r)
}

// isUpgrade Node’da `upgrade` hodisasi Express’ga tushmaydi (WebSocket yo‘llari: qurilma, miniatura, /rtc).
func isUpgrade(r *http.Request) bool {
	return r.Header.Get("Upgrade") != "" && strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade")
}

func (h *handler) security(w http.ResponseWriter, policy string) {
	hd := w.Header()
	hd.Set("Content-Security-Policy", policy)
	hd.Set("X-Content-Type-Options", "nosniff")
	hd.Set("Referrer-Policy", "no-referrer")
}

// page har javobga yangi nonce: UI kutubxonasi (Radix scroll lock) qo‘shadigan <style> faqat shu nonce bilan o‘tadi.
func (h *handler) page(w http.ResponseWriter, r *http.Request) {
	var n [16]byte
	rand.Read(n[:])
	nonce := base64.StdEncoding.EncodeToString(n[:])
	body := []byte(strings.Replace(h.index, "<head>", `<head><meta name="csp-nonce" content="`+nonce+`">`, 1))
	h.security(w, CSP(h.cfg.GatewayOrigin, nonce))
	w.Header().Set("Cache-Control", "no-store")
	h.send(w, r, http.StatusOK, "text/html; charset=utf-8", body)
}

// send Express `res.send`: ETag (bo‘lmasa), 304, Content-Length, HEAD’da tanasiz.
func (h *handler) send(w http.ResponseWriter, r *http.Request, status int, contentType string, body []byte) {
	hd := w.Header()
	if hd.Get("ETag") == "" {
		hd.Set("ETag", httpx.WeakETag(body))
	}
	if httpx.Fresh(r, status, hd.Get("ETag"), hd.Get("Last-Modified")) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	hd.Set("Content-Type", contentType)
	hd.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		w.Write(body)
	}
}

// fail serve-static xatosi (`mountStaticWeb` ichidagi callback): 403 → 404, qolgan holat saqlanadi, tana doim "Not found".
// Xatodan oldin qo‘yilgan sarlavhalar (412/416 da fayl ETag’i, Cache-Control, Content-Range) javobda qoladi: Nest’da ham shunday.
func (h *handler) fail(w http.ResponseWriter, r *http.Request, status int) {
	if status == http.StatusForbidden {
		status = http.StatusNotFound
	}
	h.security(w, CSP(h.cfg.GatewayOrigin, ""))
	h.send(w, r, status, "text/plain; charset=utf-8", []byte("Not found"))
}

// asset `send` ning yo‘l tekshiruvi va fayl uzatishi (index o‘chiq, dotfiles: deny, redirect: yoqilgan).
func (h *handler) asset(w http.ResponseWriter, r *http.Request, raw string) {
	rest := strings.TrimPrefix(raw, "/assets") // serve-static ko‘radigan yo‘l: doim "/" bilan boshlanadi
	decoded, err := url.PathUnescape(rest)
	if err != nil || !utf8.ValidString(decoded) || strings.ContainsRune(decoded, 0) {
		h.fail(w, r, http.StatusBadRequest)
		return
	}
	clean := path.Clean("." + decoded)
	if clean == ".." || strings.HasPrefix(clean, "../") || hasDotPart(clean) {
		h.fail(w, r, http.StatusNotFound)
		return
	}
	file := filepath.Join(h.root, "assets", filepath.FromSlash(clean))
	info, err := os.Stat(file) // symlink’larga ergashadi, Node fs.stat kabi
	switch {
	case errors.Is(err, os.ErrNotExist), errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.ENAMETOOLONG):
		h.fail(w, r, http.StatusNotFound)
		return
	case err != nil:
		h.fail(w, r, http.StatusInternalServerError)
		return
	}
	trailing := strings.HasSuffix(rest, "/")
	if info.IsDir() {
		if trailing {
			h.fail(w, r, http.StatusNotFound)
		} else {
			h.redirectDir(w, r, raw)
		}
		return
	}
	if trailing {
		h.fail(w, r, http.StatusNotFound)
		return
	}
	f, err := os.Open(file)
	if err != nil {
		h.fail(w, r, http.StatusInternalServerError)
		return
	}
	defer f.Close()
	h.file(w, r, f, info)
}

// hasDotPart send `containsDotFile`: uzunligi 1 dan katta va nuqtadan boshlangan har qanday yo‘l qismi.
func hasDotPart(clean string) bool {
	for part := range strings.SplitSeq(clean, "/") {
		if len(part) > 1 && part[0] == '.' {
			return true
		}
	}
	return false
}

var htmlEscape = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#39;")

// redirectDir serve-static: papka oxirgi "/"siz so‘ralsa 301 (HTML hujjat, `default-src 'none'`); panel sarlavhalarisiz.
// shortcut: Location’ga encodeUrl qo‘llanmaydi (yo‘l mijozdan xom keladi, allaqachon foiz-kodlangan).
func (h *handler) redirectDir(w http.ResponseWriter, r *http.Request, raw string) {
	loc := strings.TrimLeft(raw+"/", "/")
	loc = "/" + loc
	if r.URL.RawQuery != "" {
		loc += "?" + r.URL.RawQuery
	}
	doc := "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Redirecting</title>\n</head>\n<body>\n<pre>Redirecting to " +
		htmlEscape.Replace(loc) + "</pre>\n</body>\n</html>\n"
	hd := w.Header()
	hd.Set("Content-Type", "text/html; charset=UTF-8")
	hd.Set("Content-Length", strconv.Itoa(len(doc)))
	hd.Set("Content-Security-Policy", "default-src 'none'")
	hd.Set("X-Content-Type-Options", "nosniff")
	hd.Set("Location", loc)
	w.WriteHeader(http.StatusMovedPermanently)
	if r.Method != http.MethodHead {
		io.WriteString(w, doc)
	}
}

// file `send.send`: sarlavhalar, shartli so‘rovlar (412/304), bitta Range (206/416), HEAD.
func (h *handler) file(w http.ResponseWriter, r *http.Request, f *os.File, info os.FileInfo) {
	hd := w.Header()
	h.security(w, CSP(h.cfg.GatewayOrigin, ""))
	hd.Set("Cache-Control", "public, max-age=31536000, immutable")
	hd.Set("Accept-Ranges", "bytes")
	// Node `stat.mtime` ms ga yaxlitlanadi (qirqilmaydi): Last-Modified ham, ETag ham shundan.
	mtime := time.UnixMilli((info.ModTime().UnixNano() + 500_000) / 1_000_000)
	lastModified := mtime.UTC().Format(http.TimeFormat)
	hd.Set("Last-Modified", lastModified)
	etag := fmt.Sprintf(`W/"%x-%x"`, info.Size(), mtime.UnixMilli())
	hd.Set("ETag", etag)
	hd.Set("Content-Type", contentType(info.Name()))

	if conditional(r) {
		if preconditionFailed(r, etag, lastModified) {
			h.fail(w, r, http.StatusPreconditionFailed)
			return
		}
		if httpx.Fresh(r, http.StatusOK, etag, lastModified) {
			hd.Del("Content-Type")
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	size := info.Size()
	offset, length, status := int64(0), size, http.StatusOK
	if rng := strings.Join(r.Header.Values("Range"), ", "); bytesRange.MatchString(rng) && rangeFresh(r, etag, lastModified) {
		ranges, state := parseRange(size, rng)
		switch {
		case state == rangeUnsatisfiable:
			hd.Set("Content-Range", fmt.Sprintf("bytes */%d", size))
			h.fail(w, r, http.StatusRequestedRangeNotSatisfiable)
			return
		case state == rangeOK && len(ranges) == 1:
			status = http.StatusPartialContent
			offset, length = ranges[0].start, ranges[0].end-ranges[0].start+1
			hd.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", ranges[0].start, ranges[0].end, size))
		}
	}
	hd.Set("Content-Length", strconv.FormatInt(length, 10))
	if r.Method == http.MethodHead {
		w.WriteHeader(status)
		return
	}
	rc := http.NewResponseController(w)
	rc.SetWriteDeadline(time.Now().Add(assetTimeout))
	w.WriteHeader(status)
	io.Copy(w, io.NewSectionReader(f, offset, length))
}

func conditional(r *http.Request) bool {
	for _, name := range []string{"If-Match", "If-Unmodified-Since", "If-None-Match", "If-Modified-Since"} {
		if r.Header.Get(name) != "" {
			return true
		}
	}
	return false
}

// preconditionFailed send `isPreconditionFailure`: If-Match (zaif taqqoslash) yoki If-Unmodified-Since.
func preconditionFailed(r *http.Request, etag, lastModified string) bool {
	if match := strings.Join(r.Header.Values("If-Match"), ", "); match != "" {
		return match != "*" && !httpx.ETagIn(match, etag)
	}
	if since, err := http.ParseTime(r.Header.Get("If-Unmodified-Since")); err == nil {
		last, err := http.ParseTime(lastModified)
		return err != nil || last.After(since)
	}
	return false
}

// rangeFresh send `isRangeFresh`: If-Range ETag (qo‘sh tirnoq bor) yoki sana ko‘rinishida.
func rangeFresh(r *http.Request, etag, lastModified string) bool {
	ifRange := r.Header.Get("If-Range")
	switch {
	case ifRange == "":
		return true
	case strings.Contains(ifRange, `"`):
		return strings.Contains(ifRange, etag)
	}
	last, err := http.ParseTime(lastModified)
	asked, err2 := http.ParseTime(ifRange)
	return err == nil && err2 == nil && !last.After(asked)
}
