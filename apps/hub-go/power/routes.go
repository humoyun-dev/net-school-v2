package power

import (
	"database/sql"
	"math"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

// Deps quvvat yo‘llari bog‘liqliklari.
type Deps struct {
	DB   *sql.DB
	Now  func() time.Time
	Mesh *remotesessions.Mesh
}

// Routes power.controller.ts va power-schedules.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now, Mesh: d.Mesh}
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/power-actions/preview", Handle: func(c *httpx.Ctx) {
			in, ok := decode(c, parsePreview)
			if !ok {
				return
			}
			httpx.Stretch(c.W, httpx.MeshWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Preview(ctx, c.Actor, c.CorrelationID, in)
			Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/power-actions", Handle: func(c *httpx.Ctx) {
			// Nest tartibi: kalit, tana, xizmat.
			key, ok := Key(c)
			if !ok {
				return
			}
			in, ok := decode(c, func(b httpx.Body) (Request, bool) { return parseAction(b, true) })
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, body, err := s.Create(ctx, c.Actor, c.CorrelationID, key, in)
			Reply(c, status, body, err)
		}},
		{Method: "GET", Pattern: "/api/v1/power-actions", Handle: func(c *httpx.Ctx) {
			limit, ok := Limit(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.List(ctx, c.Actor, limit)
			Reply(c, http.StatusOK, map[string]any{"actions": out}, err)
		}},
		{Method: "GET", Pattern: "/api/v1/power-actions/{id}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Get(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/power-actions/{id}/cancel", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Cancel(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/power-schedules", Handle: func(c *httpx.Ctx) {
			key, ok := Key(c)
			if !ok {
				return
			}
			in, ok := decode(c, func(b httpx.Body) (Request, bool) { return parseSchedule(b, true) })
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, body, err := s.CreateSchedule(ctx, c.Actor, c.CorrelationID, key, in)
			Reply(c, status, body, err)
		}},
		{Method: "GET", Pattern: "/api/v1/power-schedules", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.ListSchedules(ctx, c.Actor)
			Reply(c, http.StatusOK, map[string]any{"schedules": out}, err)
		}},
		{Method: "PATCH", Pattern: "/api/v1/power-schedules/{id}", Handle: func(c *httpx.Ctx) {
			var b httpx.Body
			in, ok := update{}, httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
			if ok {
				in, ok = parseUpdate(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.UpdateSchedule(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"), in)
			Reply(c, http.StatusOK, out, err)
		}},
		{Method: "DELETE", Pattern: "/api/v1/power-schedules/{id}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.RemoveSchedule(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id")); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
	}
}

// Reply muvaffaqiyatli natijani status bilan yoki xatoni Nest konvertida yozadi.
func Reply(c *httpx.Ctx, status int, out any, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	httpx.SendJSON(c.W, c.R, status, out)
}

// Key `idempotencyKeyOf`: sarlavha yo‘q yoki yaroqsiz bo‘lsa javob yozilgan va ok=false.
func Key(c *httpx.Ctx) (string, bool) {
	key, ok := idempotency.KeyOf(c.R.Header)
	if !ok {
		httpx.Respond(c, &httpx.APIError{Code: "validation_failed", Message: "Idempotency-Key header is required"})
	}
	return key, ok
}

// Limit `listQuerySchema`: `z.coerce.number().int().min(1).max(100).default(50)`; yaroqsiz bo‘lsa javob yozilgan.
func Limit(c *httpx.Ctx) (int, bool) {
	values := httpx.ParseQuery(c.R.URL.RawQuery)["limit"]
	if len(values) == 0 {
		return 50, true
	}
	n, ok := httpx.JSNumber(values[0])
	if len(values) != 1 || !ok || n != math.Trunc(n) || n < 1 || n > 100 {
		httpx.Respond(c, httpx.Validation)
		return 0, false
	}
	return int(n), true
}

// decode JSON tanani o‘qib parse’dan o‘tkazadi; yaroqsiz bo‘lsa `validation_failed` yozilgan va ok=false.
func decode(c *httpx.Ctx, parse func(httpx.Body) (Request, bool)) (Request, bool) {
	var b httpx.Body
	in, ok := Request{}, httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
	if ok {
		in, ok = parse(b)
	}
	if !ok {
		httpx.Respond(c, httpx.Validation)
	}
	return in, ok
}
