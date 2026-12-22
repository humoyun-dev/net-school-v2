package httpx

import (
	"database/sql"
	"net/http"
	"path"
	"strings"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/session"
)

// Route bitta v1 yo‘li. Pattern Go ServeMux sintaksisida: "/api/v1/commands/{commandId}".
type Route struct {
	Method, Pattern string
	// Public: sessiyasiz (login, healthz). Device: cookie va Origin o‘rniga qurilma imzosi.
	Public, Device, AllowDuringPasswordChange bool
	Handle                                    func(*Ctx)
	// Limit JSON tana chegarasi (nil — BodyLimit). Tana o‘qilishidan oldin chaqiriladi, shuning uchun imzo hali tekshirilmagan.
	Limit func(http.ResponseWriter, *http.Request) int64
}

// Ctx Nest requestContext va authenticatedUser ning Go ko‘rinishi. Public va Device yo‘llarida Actor va Session nil.
type Ctx struct {
	W                        http.ResponseWriter
	R                        *http.Request
	DB                       *sql.DB
	Actor                    *access.Actor
	Session                  *session.Session
	SessionID, CorrelationID string
}

// Mux Nest tartibini takrorlaydi: correlation → JSON tana (64 KiB) → marshrut → Origin → sessiya → parol talabi → handler.
// Mos yo‘l bo‘lmasa so‘rov fallback’ga o‘zgarishsiz uzatiladi, fallback nil bo‘lsa 404 not_found.
func Mux(db *sql.DB, publicOrigin string, routes []Route, fallback http.Handler) http.Handler {
	inner := http.NewServeMux()
	limits := map[string]func(http.ResponseWriter, *http.Request) int64{}
	for _, rt := range routes {
		if rt.Limit != nil {
			limits[rt.Method+" "+rt.Pattern] = rt.Limit
		}
		inner.HandleFunc(rt.Method+" "+rt.Pattern, func(w http.ResponseWriter, r *http.Request) {
			c := &Ctx{W: w, R: r, DB: db, CorrelationID: w.Header().Get(CorrelationHeader)}
			if !rt.Device && !sameOrigin(r, publicOrigin) {
				Fail(w, r, "scope_denied", "", "")
				return
			}
			if !rt.Public && !rt.Device && !authenticate(c, rt.AllowDuringPasswordChange) {
				return
			}
			rt.Handle(c)
		})
	}
	// Usul mos kelmasa ham Nest kabi 404 bo‘lsin: umumiy "/" naqshi ServeMux’ning 405 javobini yopadi.
	inner.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { Fail(w, r, "not_found", "", "") })
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target := match(inner, r)
		if target == nil && fallback != nil {
			fallback.ServeHTTP(w, r)
			return
		}
		w.Header().Set(CorrelationHeader, correlationID(r.Header))
		// Nest body-parser’i router’dan oldin ishlaydi: tana xatosi 404, 403 va 401 dan ustun.
		limit := int64(BodyLimit)
		if target != nil && len(limits) > 0 {
			if _, pattern := inner.Handler(target); limits[pattern] != nil {
				limit = limits[pattern](w, target)
			}
		}
		if _, _, err := readJSON(r, limit); err != nil {
			failBody(w, r, err)
			return
		}
		if target == nil {
			Fail(w, r, "not_found", "", "")
			return
		}
		target.Body = r.Body // yuqorida buferlangan tana
		inner.ServeHTTP(w, target)
	})
}

// Patterns Mux marshrutlash qoidasi (match) bilan so‘rovga mos yo‘l naqshini usulsiz qaytaradi; mos kelmasa "".
// route_usage jurnali xom yo‘l o‘rniga shu naqshni yozadi.
func Patterns(routes []Route) func(*http.Request) string {
	mux := http.NewServeMux()
	for _, rt := range routes {
		mux.Handle(rt.Method+" "+rt.Pattern, http.NotFoundHandler())
	}
	mux.Handle("/", http.NotFoundHandler())
	return func(r *http.Request) string {
		target := match(mux, r)
		if target == nil {
			return ""
		}
		_, pattern := mux.Handler(target)
		_, path, _ := strings.Cut(pattern, " ")
		return path
	}
}

// match Express marshrutini topadi: oxiridagi bitta "/" ixtiyoriy, "//" yoki ".." li yo‘l topilmaydi (ServeMux esa redirect qiladi).
// shortcut: Express katta-kichik harfni farqlamaydi, ServeMux farqlaydi; mijozlar kanonik yo‘l yuboradi.
func match(mux *http.ServeMux, r *http.Request) *http.Request {
	p := r.URL.EscapedPath()
	trimmed := p
	if len(p) > 1 && strings.HasSuffix(p, "/") {
		trimmed = p[:len(p)-1]
	}
	if r.Method == http.MethodConnect || path.Clean(trimmed) != trimmed {
		return nil
	}
	if trimmed != p {
		u := *r.URL
		u.Path, u.RawPath = strings.TrimSuffix(u.Path, "/"), strings.TrimSuffix(u.RawPath, "/")
		r = r.WithContext(r.Context())
		r.URL = &u
	}
	if _, pattern := mux.Handler(r); pattern == "/" {
		return nil
	}
	return r
}
