// Package nestproxy Go hub ko‘chirmagan yo‘llarni NestJS’ga uzatadi: HTTP va WebSocket upgrade.
package nestproxy

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// New upstream manziliga uzatuvchi ishlovchi qaytaradi. Ulanish faqat caFile dagi CA bilan tekshiriladi,
// server nomi upstream URL’idan olinadi. https bo‘lmagan manzil yoki CA’siz sozlama rad etiladi.
func New(upstream *url.URL, caFile string) (http.Handler, error) {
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
			log.Printf("nestproxy: %s %s: %v", r.Method, r.URL.Path, err)
			w.Header().Set(httpx.CorrelationHeader, r.Header.Get(httpx.CorrelationHeader))
			httpx.Fail(w, r, "upstream_unavailable", "", "")
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Hub serverining 10 s o‘qish/yozish taymautlari yuklash, long-poll va oqimlarni kesmasin.
		rc := http.NewResponseController(w)
		rc.SetReadDeadline(time.Time{})
		rc.SetWriteDeadline(time.Time{})
		// ID bir marta chiqariladi: Nest’ga, 503 konvertiga va javob sarlavhasiga bir xil boradi.
		r.Header.Set(httpx.CorrelationHeader, httpx.CorrelationID(r.Header))
		proxy.ServeHTTP(w, r)
	}), nil
}
