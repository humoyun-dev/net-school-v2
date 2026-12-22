package httpx

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strings"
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
	return context.WithTimeout(context.WithoutCancel(c.R.Context()), WorkTimeout)
}

// WorkTimeout bitta mutatsiya ishi (DB bosqichi) uchun chegara. Doimiy: hech bir sinov uni o‘zgartirmaydi (sekin tana sinovlari
// `Work` kontekstini emas, tana oqimini kechiktiradi).
const WorkTimeout = 30 * time.Second

// After uzoq tana bosqichidan (fayl yuklash) keyin DB ishi uchun yangi kontekst: `Work` konteksti tana oqimi davomida ham ishlaydi,
// shuning uchun sekin yuklash tugagach u allaqachon muddati o‘tgan bo‘ladi va `database/sql` uni rad etardi (fayl diskda, javob 500).
// Mijoz uzilishi bu ishni to‘xtatmaydi (Work kabi).
func After(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), WorkTimeout)
}

// PeerIP request-context.ts `clientIpOf`: soket manzili ishonchli proksi (TRUSTED_PROXY_ADDRESSES) bo‘lsa X-Forwarded-For ning
// eng o‘ng yozuvi (proksi o‘zi qo‘shgan), aks holda soket manzili. Ishonchsiz manbadan kelgan sarlavha soxta bo‘lishi mumkin.
func PeerIP(r *http.Request, trusted map[string]bool) string {
	socket := r.RemoteAddr
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		socket = host
	}
	if socket == "" || !trusted[NormalizeIP(socket)] {
		return socket
	}
	forwarded := strings.Join(r.Header.Values("X-Forwarded-For"), ",")
	last := strings.TrimSpace(forwarded[strings.LastIndex(forwarded, ",")+1:])
	if _, err := netip.ParseAddr(last); err != nil {
		return socket
	}
	return NormalizeIP(last)
}

var mappedIPv4 = regexp.MustCompile(`^::ffff:(\d+\.\d+\.\d+\.\d+)$`)

// NormalizeIP common/ip.ts `normalizeIp`: kichik harf va IPv4-mapped IPv6 (`::ffff:10.0.0.2`) IPv4 ko‘rinishiga.
func NormalizeIP(ip string) string {
	return mappedIPv4.ReplaceAllString(strings.ToLower(ip), "$1")
}

// ParseTrustedProxies config.ts `TRUSTED_PROXY_ADDRESSES`: vergul bilan ajratilgan IP manzillar; bo‘sh — hech biri.
func ParseTrustedProxies(raw string) (map[string]bool, error) {
	out := map[string]bool{}
	entries := strings.Split(raw, ",")
	if len(entries) == 1 && JSTrim(entries[0]) == "" {
		return out, nil
	}
	for _, entry := range entries {
		entry = JSTrim(entry)
		if _, err := netip.ParseAddr(entry); err != nil {
			return nil, errors.New("TRUSTED_PROXY_ADDRESSES must be a comma-separated list of IP addresses")
		}
		out[NormalizeIP(entry)] = true
	}
	return out, nil
}
