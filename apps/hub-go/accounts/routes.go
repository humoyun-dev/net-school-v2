package accounts

import (
	"database/sql"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
)

// Deps yo‘llar bog‘liqliklari.
type Deps struct {
	DB  *sql.DB
	Now func() time.Time
}

// Routes accounts.controller.ts va device-accounts.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now}
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/account-actions/inventory", Handle: func(c *httpx.Ctx) {
			// `parseSiteId`: yo‘q yoki bo‘sh — butun tashkilot.
			var siteID *string
			if v := httpx.ParseQuery(c.R.URL.RawQuery)["siteId"]; len(v) > 1 || len(v) == 1 && v[0] != "" && !httpx.IsUUID(v[0]) {
				httpx.Respond(c, httpx.Validation)
				return
			} else if len(v) == 1 && v[0] != "" {
				siteID = &v[0]
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Inventory(ctx, c.Actor, c.CorrelationID, siteID)
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/account-actions/preview", Handle: func(c *httpx.Ctx) {
			in, ok := decode(c, false)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Preview(ctx, c.Actor, c.CorrelationID, in)
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/account-actions", Handle: func(c *httpx.Ctx) {
			// Nest tartibi: kalit, tana, xizmat.
			key, ok := power.Key(c)
			if !ok {
				return
			}
			in, ok := decode(c, true)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, body, err := s.Create(ctx, c.Actor, c.CorrelationID, key, in)
			power.Reply(c, status, body, err)
		}},
		{Method: "GET", Pattern: "/api/v1/account-actions", Handle: func(c *httpx.Ctx) {
			limit, ok := power.Limit(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.List(ctx, c.Actor, c.CorrelationID, limit)
			power.Reply(c, http.StatusOK, map[string]any{"actions": out}, err)
		}},
		{Method: "GET", Pattern: "/api/v1/account-actions/{id}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Get(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "GET", Pattern: "/api/v1/device/helper/account-action", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			action, err := s.Pending(ctx, device.ID)
			power.Reply(c, http.StatusOK, map[string]any{"action": action}, err)
		}},
		{Method: "PUT", Pattern: "/api/v1/device/helper/account-action/{id}/result", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			var b httpx.Body
			var results []Result
			ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
			if ok {
				results, ok = parseResults(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.Report(ctx, device, c.R.PathValue("id"), c.CorrelationID, results); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
	}
}

func decode(c *httpx.Ctx, confirm bool) (Input, bool) {
	var b httpx.Body
	in, ok := Input{}, httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
	if ok {
		in, ok = parseInput(b, confirm)
	}
	if !ok {
		httpx.Respond(c, httpx.Validation)
	}
	return in, ok
}
