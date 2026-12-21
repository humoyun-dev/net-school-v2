package httpx

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
)

// APIError Nest ApiError(code, message, reason): xizmatlar shuni qaytaradi, Respond uni xato konvertiga yozadi.
// Message bo‘sh bo‘lsa kodning standart matni ishlatiladi.
type APIError struct{ Code, Message, Reason string }

func (e *APIError) Error() string { return "httpx: " + e.Code + " " + e.Reason }

// Standart xatolar (xabarsiz, sababsiz): bu qiymatlar o‘zgarmaydi.
var (
	Validation      = &APIError{Code: "validation_failed"}
	Unauthenticated = &APIError{Code: "unauthenticated"}
	RateLimited     = &APIError{Code: "rate_limited"}
)

// Respond xizmat xatosini yozadi: APIError, access.ErrDenied/ErrUnauthenticated va idempotency.ErrConflict Nest
// konvertiga aylanadi, qolgani serverda correlation ID bilan loglanib 500 internal bo‘ladi (matni mijozga chiqmaydi).
func Respond(c *Ctx, err error) {
	var api *APIError
	switch {
	case errors.As(err, &api):
		Fail(c.W, c.R, api.Code, api.Message, api.Reason)
	case errors.Is(err, access.ErrDenied):
		Fail(c.W, c.R, "scope_denied", "", "")
	case errors.Is(err, access.ErrUnauthenticated):
		Fail(c.W, c.R, "unauthenticated", "", "")
	case errors.Is(err, idempotency.ErrConflict):
		Fail(c.W, c.R, "conflict", idempotency.ConflictMessage, "")
	default:
		log.Printf("[%s] %s %s: %v", c.CorrelationID, c.R.Method, c.R.URL.Path, err)
		Fail(c.W, c.R, "internal", "", "")
	}
}

// Work mutatsiya ishi uchun kontekst: mijoz uzilsa ham ish tugaydi (Nest so‘rovni to‘xtatmaydi), 30 soniya bilan chegaralangan.
// Aks holda uzib yuborilgan login urinishi xatolar hisoblagichiga tushmay qolardi.
func Work(c *Ctx) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(c.R.Context()), 30*time.Second)
}

// PeerIP Go old eshik: mijoz manzili soket manzili (X-Forwarded-For e’tiborga olinmaydi).
func PeerIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}
