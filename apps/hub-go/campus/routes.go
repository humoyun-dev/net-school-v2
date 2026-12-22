package campus

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
)

// downloadWindow katta paket yuklab olinishi (software helper yo‘li bilan bir xil).
const downloadWindow = 2 * time.Hour

// Deps markaz yo‘llari bog‘liqliklari; PackagesDir bo‘sh — paket ombori yo‘q.
type Deps struct {
	DB             *sql.DB
	Now            func() time.Time
	PackagesDir    string
	TrustedProxies map[string]bool
}

// noStore Nest `@Header`: handler’dan oldin qo‘yiladi, tekshiruv va rad etish javobida ham qoladi.
func noStore(c *httpx.Ctx) { c.W.Header().Set("Cache-Control", "no-store") }

// value JSON tana jsonord daraxti sifatida; bo‘sh JSON tana — `{}` (body-parser).
func value(r *http.Request, limit int64) (any, bool) {
	var raw json.RawMessage
	if httpx.DecodeBody(r, limit, &raw) != nil {
		return nil, false
	}
	if len(raw) == 0 {
		return jsonord.NewObj(), true
	}
	v, err := jsonord.Parse(raw)
	return v, err == nil
}

// signedBody imzolangan asl baytlar; JSON parser o‘qimaydigan tana imzoga kirmaydi, shuning uchun rad etiladi.
func signedBody(c *httpx.Ctx) ([]byte, bool) {
	if c.R.ContentLength == 0 {
		return []byte{}, true
	}
	media, params, err := mime.ParseMediaType(c.R.Header.Get("Content-Type"))
	charset := strings.ToLower(params["charset"])
	if err != nil || media != "application/json" || charset != "" && charset != "utf-8" {
		return nil, false
	}
	body, err := io.ReadAll(io.LimitReader(c.R.Body, MaxSyncBody+1))
	if err != nil {
		return nil, false
	}
	c.R.Body = io.NopCloser(bytes.NewReader(body))
	return body, true
}

func (s *Central) device(c *httpx.Ctx) (Authenticated, bool) {
	body, ok := signedBody(c)
	if !ok {
		httpx.Respond(c, httpx.Unauthenticated)
		return Authenticated{}, false
	}
	ctx, cancel := httpx.Work(c)
	defer cancel()
	hub, err := s.Verify(ctx, c.R, body)
	if err != nil {
		httpx.Respond(c, err)
	}
	return hub, err == nil
}

// Routes campus-admin, campus-hub va campus-sync controller’lari.
func Routes(d Deps) []httpx.Route {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	s := &Central{DB: d.DB, Now: d.Now, Claims: identity.NewThrottle(now), PackagesDir: d.PackagesDir}
	const hubs = "/api/v1/campus-hubs"
	return []httpx.Route{
		{Method: "POST", Pattern: hubs + "/pairings", Handle: func(c *httpx.Ctx) {
			noStore(c)
			v, ok := value(c.R, httpx.BodyLimit)
			var name string
			if ok {
				name, ok = parsePairing(v)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.CreatePairing(ctx, c.Actor, c.CorrelationID, name)
			power.Reply(c, http.StatusCreated, out, err)
		}},
		{Method: "GET", Pattern: hubs, Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.List(ctx, c.Actor, c.CorrelationID)
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "GET", Pattern: hubs + "/{id}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Detail(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "GET", Pattern: hubs + "/{id}/audit", Handle: func(c *httpx.Ctx) {
			q, ok := parseAuditQuery(c.R.URL.RawQuery)
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Audit(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"), q)
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: hubs + "/{id}/actions", Handle: func(c *httpx.Ctx) {
			// Nest tartibi: kalit, tana, xizmat.
			key, ok := power.Key(c)
			if !ok {
				return
			}
			v, ok := value(c.R, httpx.BodyLimit)
			var in createInput
			if ok {
				in, ok = parseAction(v)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, body, err := s.Create(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"), key, in)
			power.Reply(c, status, body, err)
		}},
		{Method: "GET", Pattern: hubs + "/{id}/actions", Handle: func(c *httpx.Ctx) {
			limit, ok := queryLimit(httpx.ParseQuery(c.R.URL.RawQuery), 100)
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.ListActions(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"), limit)
			power.Reply(c, http.StatusOK, map[string]any{"actions": out}, err)
		}},
		{Method: "POST", Pattern: hubs + "/{id}/actions/{actionId}/cancel", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Cancel(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"), c.R.PathValue("actionId"))
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "POST", Pattern: hubs + "/{id}/revoke", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Revoke(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			power.Reply(c, http.StatusOK, out, err)
		}},
		// Kampus hub’i sessiya va Origin’siz keladi: token — yagona hujjat.
		{Method: "POST", Pattern: "/api/v1/campus/claim", Public: true, Device: true, Handle: func(c *httpx.Ctx) {
			noStore(c)
			v, ok := value(c.R, httpx.BodyLimit)
			var token, publicKey string
			if ok {
				token, publicKey, ok = parseClaim(v)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Claim(ctx, token, publicKey, httpx.PeerIP(c.R, d.TrustedProxies), c.CorrelationID)
			power.Reply(c, http.StatusCreated, out, err)
		}},
		{Method: "POST", Pattern: "/api/v1/campus/sync", Device: true, Limit: s.largeBody, Handle: func(c *httpx.Ctx) {
			hub, ok := s.device(c)
			if !ok {
				return
			}
			v, ok := value(c.R, MaxSyncBody)
			var in syncInput
			if ok {
				in, ok = parseSync(v)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.Sync(ctx, hub, in, c.CorrelationID)
			power.Reply(c, http.StatusOK, out, err)
		}},
		{Method: "GET", Pattern: "/api/v1/campus/packages/{sha256}", Device: true, Handle: func(c *httpx.Ctx) {
			hub, ok := s.device(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			path, size, err := s.Package(ctx, hub, c.R.PathValue("sha256"))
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
	}
}
