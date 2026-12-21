package httpx

import (
	"net/http"
	"strings"
)

// CSRF: o‘zgartiruvchi so‘rov faqat o‘z origin’imizdan (Nest OriginGuard). Node takroriy sarlavhalarni ", " bilan qo‘shadi.
// Sarlavha yoki publicOrigin bo‘sh bo‘lsa rad etiladi.
func sameOrigin(r *http.Request, publicOrigin string) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return true
	}
	origin := strings.Join(r.Header.Values("Origin"), ", ")
	return origin != "" && origin == publicOrigin
}
