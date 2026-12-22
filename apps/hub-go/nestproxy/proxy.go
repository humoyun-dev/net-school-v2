// Package nestproxy Go hub ko‘chirmagan yo‘llarni NestJS’ga uzatadi: HTTP va WebSocket upgrade.
package nestproxy

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"sync/atomic"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// BodyIdleTimeout uzatilayotgan so‘rov tanasida ketma-ket ikki o‘qish orasidagi eng uzun tanaffus. Node’ning standart
// headersTimeout qiymati (60 s) yarmi: LAN’dagi haqiqiy yuklash bundan uzoq to‘xtamaydi, sekin tomchilatuvchi mijoz esa
// NestJS requestTimeout’i (300 s) tugaguncha goroutine va ulanishni ushlab tura olmaydi.
const BodyIdleTimeout = 30 * time.Second

// New upstream manziliga uzatuvchi ishlovchi qaytaradi. Ulanish faqat caFile dagi CA bilan tekshiriladi,
// server nomi upstream URL’idan olinadi. https bo‘lmagan manzil yoki CA’siz sozlama rad etiladi.
func New(upstream *url.URL, caFile string) (http.Handler, error) {
	return newProxy(upstream, caFile, BodyIdleTimeout)
}

func newProxy(upstream *url.URL, caFile string, idle time.Duration) (http.Handler, error) {
	if upstream == nil || upstream.Scheme != "https" || upstream.Hostname() == "" {
		return nil, errors.New("HUB_NEST_UPSTREAM https manzili bo‘lishi kerak")
	}
	pem, err := os.ReadFile(caFile)
	if err != nil {
		return nil, errors.New("HUB_NEST_CA o‘qilmadi")
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		return nil, errors.New("HUB_NEST_CA da sertifikat yo‘q")
	}
	transport := &http.Transport{
		// Tizim proksisi ichki NestJS aloqasiga aralashmasin; sarlavhalar o‘zgarmasin (gzip’ni tiklamaymiz).
		Proxy:               nil,
		TLSClientConfig:     &tls.Config{RootCAs: roots, ServerName: upstream.Hostname(), MinVersion: tls.VersionTLS12},
		DisableCompression:  true,
		MaxIdleConnsPerHost: 64,
		IdleConnTimeout:     90 * time.Second,
		TLSHandshakeTimeout: 5 * time.Second,
	}
	proxy := &httputil.ReverseProxy{
		// Rewrite mijozning X-Forwarded-* sarlavhalarini olib tashlaydi: Nest faqat Go ko‘rgan soket manzilini oladi.
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(upstream)
			r.Out.Host = r.In.Host
			r.SetXForwarded()
		},
		Transport:     transport,
		FlushInterval: -1, // long-poll va oqimlar kechikmasin
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			// Server o‘qish muddati tugasa so‘rov konteksti bekor bo‘ladi, shuning uchun sabab idleBody’da yoziladi.
			stalled := false
			if b, ok := r.Context().Value(idleKey{}).(*idleBody); ok {
				stalled = b.stalled.Load()
			}
			if stalled || !errors.Is(err, context.Canceled) {
				// EscapedPath: dekodlangan yo‘ldagi yangi qator jurnalga soxta qator yozdira olardi (route_usage shunga tayanadi).
				log.Printf("nestproxy: %s %s: %v", r.Method, r.URL.EscapedPath(), err)
			}
			w.Header().Set(httpx.CorrelationHeader, r.Header.Get(httpx.CorrelationHeader))
			if stalled {
				httpx.FailStatus(w, r, http.StatusRequestTimeout, "validation_failed", "Request body timed out", "")
				return
			}
			httpx.Fail(w, r, "upstream_unavailable", "", "")
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Hub serverining 10 s o‘qish/yozish taymautlari yuklash, long-poll va oqimlarni kesmasin.
		// Javob tomonini upstream cheklaydi; tana tomonini idleBody (har o‘qishdan keyin yangilanadigan muddat).
		rc := http.NewResponseController(w)
		setDeadline(rc.SetReadDeadline(time.Time{}))
		setDeadline(rc.SetWriteDeadline(time.Time{}))
		if r.Body != nil && r.Body != http.NoBody {
			body := &idleBody{ReadCloser: r.Body, rc: rc, idle: idle}
			r.Body = body
			r = r.WithContext(context.WithValue(r.Context(), idleKey{}, body))
		}
		// ID bir marta chiqariladi: Nest’ga, 503 konvertiga va javob sarlavhasiga bir xil boradi.
		r.Header.Set(httpx.CorrelationHeader, httpx.CorrelationID(r.Header))
		proxy.ServeHTTP(w, r)
	}), nil
}

// setDeadline muddat o‘rnatish xatosini yozadi; qo‘llab-quvvatlanmaslik (sinov yozuvchisi) xato emas.
func setDeadline(err error) {
	if err != nil && !errors.Is(err, http.ErrNotSupported) {
		log.Printf("nestproxy: muddat o‘rnatilmadi: %v", err)
	}
}

// idleBody har o‘qishdan oldin o‘qish muddatini idle ga suradi: to‘xtab qolgan tana timeout bilan uziladi, ammo
// uzoq davom etadigan, lekin to‘xtamaydigan yuklash o‘tadi. Tana tugagach muddat olib tashlanadi, aks holda u fon
// o‘qishini (mijoz uzilganini bilish) buzib, long-poll’ni kesardi.
type idleBody struct {
	io.ReadCloser
	rc   *http.ResponseController
	idle time.Duration
	// stalled idle muddati tugaganini bildiradi: ErrorHandler 408 qaytaradi (503 emas).
	stalled atomic.Bool
}

type idleKey struct{}

func (b *idleBody) Read(p []byte) (int, error) {
	setDeadline(b.rc.SetReadDeadline(time.Now().Add(b.idle)))
	n, err := b.ReadCloser.Read(p)
	if errors.Is(err, os.ErrDeadlineExceeded) {
		b.stalled.Store(true)
	}
	if err != nil {
		setDeadline(b.rc.SetReadDeadline(time.Time{}))
	}
	return n, err
}
