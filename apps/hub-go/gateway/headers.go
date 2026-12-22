package gateway

import (
	"net/http"
	"regexp"
	"strings"
)

// Hop-by-hop headerlar (RFC 9110 7.6.1) proksi orqali o‘tmaydi.
var hopByHop = map[string]bool{"connection": true, "keep-alive": true, "proxy-authenticate": true, "proxy-authorization": true,
	"proxy-connection": true, "te": true, "trailer": true, "transfer-encoding": true, "upgrade": true}

// Brauzer bergan kredensial va yo‘naltirish headerlari upstream’ga hech qachon o‘tmaydi.
var blocked = map[string]bool{"host": true, "cookie": true, "authorization": true, "x-meshauth": true, "forwarded": true,
	"x-real-ip": true, "cf-connecting-ip": true}

func connectionTokens(h http.Header) map[string]bool {
	out := map[string]bool{}
	for _, t := range strings.Split(strings.Join(h.Values("Connection"), ","), ",") {
		if t = strings.ToLower(strings.TrimSpace(t)); t != "" {
			out[t] = true
		}
	}
	return out
}

// sanitizeRequestHeaders upstream’ga ketadigan so‘rov headerlari: qora ro‘yxatdagilar, hop-by-hop va x-forwarded-* olib tashlanadi.
func sanitizeRequestHeaders(h http.Header) map[string]string {
	named := connectionTokens(h)
	out := map[string]string{}
	for raw, values := range h {
		name := strings.ToLower(raw)
		if blocked[name] || hopByHop[name] || named[name] || strings.HasPrefix(name, "x-forwarded-") {
			continue
		}
		out[name] = strings.Join(values, ", ")
	}
	return out
}

var frameAncestors = regexp.MustCompile(`(?i)^frame-ancestors(\s|$)`)

// sanitizeResponseHeaders brauzerga qaytadigan headerlar: set-cookie (upstream cookie’si) va hop-by-hop olib tashlanadi.
// frameAncestor berilsa viewer faqat shu panel origin’ida iframe bo‘lib ochiladi (ADR 0003): x-frame-options olib tashlanadi,
// CSP frame-ancestors almashtiriladi (boshqa direktivalar saqlanadi).
func sanitizeResponseHeaders(h http.Header, frameAncestor string) http.Header {
	named := connectionTokens(h)
	out := http.Header{}
	for raw, values := range h {
		name := strings.ToLower(raw)
		if name == "set-cookie" || hopByHop[name] || named[name] {
			continue
		}
		out[http.CanonicalHeaderKey(name)] = values
	}
	if frameAncestor != "" {
		out.Del("X-Frame-Options")
		var directives []string
		for _, d := range strings.Split(strings.Join(out.Values("Content-Security-Policy"), "; "), ";") {
			if d = strings.TrimSpace(d); d != "" && !frameAncestors.MatchString(d) {
				directives = append(directives, d)
			}
		}
		out.Set("Content-Security-Policy", strings.Join(append(directives, "frame-ancestors "+frameAncestor), "; "))
	}
	return out
}
