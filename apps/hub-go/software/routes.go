package software

import (
	"database/sql"
	"net/http"
	"os"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
)

// Katta paket uchun server muddatlari. Yuklab olish helper’ning 2 soatlik budjetidan (native/helper downloadTimeout) qisqa
// bo‘lmasin: Range bilan davom ettirish yo‘q, uzilgan paket boshidan yuklanadi.
const (
	uploadWindow   = 30 * time.Minute
	downloadWindow = 2 * time.Hour
)

// Deps yo‘llar bog‘liqliklari.
type Deps struct {
	DB     *sql.DB
	Now    func() time.Time
	Config *Config
}

// Routes software.controller.ts va device-software.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now, Config: d.Config}
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/software/packages", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.List(ctx, c.Actor, c.CorrelationID)
			power.Reply(c, http.StatusOK, map[string]any{"packages": out}, err)
		}},
		{Method: "POST", Pattern: "/api/v1/software/packages", Handle: func(c *httpx.Ctx) {
			// Nest tartibi: Content-Type, so‘rov satri, ruxsat, ombor, keyin tana.
			meta, ok := parseMeta(httpx.ParseQuery(c.R.URL.RawQuery))
			if !ok || !httpx.Binary(c.R) {
				httpx.Respond(c, httpx.Validation)
				return
			}
			httpx.Stretch(c.W, uploadWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Upload(ctx, c.Actor, c.CorrelationID, meta, c.R.Body)
			power.Reply(c, http.StatusCreated, out, err)
		}},
		{Method: "DELETE", Pattern: "/api/v1/software/packages/{id}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			noContent(c, s.Retire(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id")))
		}},
		{Method: "POST", Pattern: "/api/v1/software/actions/preview", Handle: func(c *httpx.Ctx) {
			in, ok := decode(c, false)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Preview(ctx, c.Actor, c.CorrelationID, in)
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/software/actions", Handle: func(c *httpx.Ctx) {
			// Nest tartibi (quvvat va hisobdan farqli): tana, keyin kalit.
			in, ok := decode(c, true)
			if !ok {
				return
			}
			key, ok := power.Key(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, body, err := s.Create(ctx, c.Actor, c.CorrelationID, key, in)
			power.Reply(c, status, body, err)
		}},
		{Method: "GET", Pattern: "/api/v1/software/actions", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.ListActions(ctx, c.Actor, c.CorrelationID)
			power.Reply(c, http.StatusOK, map[string]any{"actions": out}, err)
		}},
		{Method: "GET", Pattern: "/api/v1/software/actions/{id}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Get(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/software/actions/{id}/resume", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Resume(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/software/actions/{id}/cancel", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Cancel(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "GET", Pattern: "/api/v1/device/helper/software-action", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			action, err := s.Fetch(ctx, device)
			power.Reply(c, http.StatusOK, map[string]any{"action": action}, err)
		}},
		{Method: "GET", Pattern: "/api/v1/device/helper/packages/{sha256}", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			path, size, err := s.Download(ctx, device, c.R.PathValue("sha256"))
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			meta := httpx.FileMeta{ContentType: "application/octet-stream", Length: size}
			file, err := os.Open(path)
			if err != nil {
				httpx.SendFileMissing(c.W, c.R, meta)
				return
			}
			defer file.Close()
			httpx.Stretch(c.W, downloadWindow)
			httpx.SendStream(c.W, c.R, file, meta)
		}},
		{Method: "PUT", Pattern: "/api/v1/device/helper/software-action/{id}/result", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			var b httpx.Body
			var result HelperResult
			ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
			if ok {
				result, ok = parseResult(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			noContent(c, s.Report(ctx, device, c.R.PathValue("id"), c.CorrelationID, result))
		}},
	}
}

func noContent(c *httpx.Ctx, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	c.W.WriteHeader(http.StatusNoContent)
}

func decode(c *httpx.Ctx, create bool) (Input, bool) {
	var b httpx.Body
	in, ok := Input{}, httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
	if ok {
		in, ok = parseInput(b, create)
	}
	if !ok {
		httpx.Respond(c, httpx.Validation)
	}
	return in, ok
}
