package auditlog

import (
	"database/sql"
	"net/http"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Deps auditlog yo‘llari uchun bog‘liqliklar.
type Deps struct{ DB *sql.DB }

// Routes audit.controller.ts.
func Routes(d Deps) []httpx.Route {
	r := &Reader{DB: d.DB}
	return []httpx.Route{{Method: "GET", Pattern: "/api/v1/audit-events", Handle: func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		page, err := r.List(ctx, c.Actor, c.CorrelationID, httpx.ParseQuery(c.R.URL.RawQuery))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, page)
	}}}
}
