package remotesessions

import (
	"net/http"
	"regexp"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
)

var fencingPattern = regexp.MustCompile(`^\d{1,19}$`)

func validMode(b httpx.Body) (string, bool) {
	mode, ok := b.Str("mode")
	return mode, ok && (mode == "view" || mode == "control")
}

func keyOf(c *httpx.Ctx) (string, bool) {
	key, ok := idempotency.KeyOf(c.R.Header)
	if !ok {
		httpx.Respond(c, &httpx.APIError{Code: "validation_failed", Message: "Idempotency-Key header is required"})
	}
	return key, ok
}

func reply(c *httpx.Ctx, status int, v any, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	httpx.SendJSON(c.W, c.R, status, v)
}

// Routes remote-sessions.controller.ts.
func Routes(s *Service) []httpx.Route {
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/lessons/{lessonId}/remote-sessions", Handle: func(c *httpx.Ctx) {
			key, ok := keyOf(c)
			if !ok {
				return
			}
			// openRemoteSessionRequestSchema: strictObject({ deviceId: uuid, mode }).
			b, ok := httpx.ReadBody(c, "deviceId", "mode")
			device, okDevice := b.Str("deviceId")
			mode, okMode := validMode(b)
			if !ok || !okDevice || !httpx.StrictUUID(device) || !okMode {
				httpx.Respond(c, httpx.Validation)
				return
			}
			httpx.Stretch(c.W, httpx.MeshWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, view, err := s.Open(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), key, device, mode)
			reply(c, status, view, err)
		}},
		// Darssiz sessiya (admin): qurilma bo‘yicha.
		{Method: "POST", Pattern: "/api/v1/devices/{deviceId}/remote-sessions", Handle: func(c *httpx.Ctx) {
			key, ok := keyOf(c)
			if !ok {
				return
			}
			b, ok := httpx.ReadBody(c, "mode")
			mode, okMode := validMode(b)
			if !ok || !okMode {
				httpx.Respond(c, httpx.Validation)
				return
			}
			httpx.Stretch(c.W, httpx.MeshWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, view, err := s.OpenForDevice(ctx, c.Actor, c.CorrelationID, c.R.PathValue("deviceId"), key, mode)
			reply(c, status, view, err)
		}},
		// Bir martalik ticket URL’i hech qayerda keshlanmaydi (xato javoblarda ham).
		{Method: "POST", Pattern: "/api/v1/remote-sessions/{sessionId}/ticket", Handle: func(c *httpx.Ctx) {
			c.W.Header().Set("Cache-Control", "no-store")
			ctx, cancel := httpx.Work(c)
			defer cancel()
			ticket, err := s.IssueTicket(ctx, c.Actor, c.CorrelationID, c.R.PathValue("sessionId"))
			reply(c, http.StatusOK, ticket, err)
		}},
		{Method: "GET", Pattern: "/api/v1/remote-sessions/{sessionId}", Handle: func(c *httpx.Ctx) {
			view, err := s.Get(c.R.Context(), c.Actor, c.CorrelationID, c.R.PathValue("sessionId"))
			reply(c, http.StatusOK, view, err)
		}},
		// Klient har 10 s’da chaqiradi (lease 30 s). renewRemoteSessionRequestSchema: strictObject({ fencing?: /^\d{1,19}$/ }).
		{Method: "POST", Pattern: "/api/v1/remote-sessions/{sessionId}/renew", Handle: func(c *httpx.Ctx) {
			var b httpx.Body
			ok := httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil && b.Within("fencing")
			var fencing *string
			if _, present := b["fencing"]; ok && present {
				value, valid := b.Str("fencing")
				ok = valid && fencingPattern.MatchString(value)
				fencing = &value
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			view, err := s.Renew(ctx, c.Actor, c.CorrelationID, c.R.PathValue("sessionId"), fencing)
			reply(c, http.StatusOK, view, err)
		}},
		{Method: "DELETE", Pattern: "/api/v1/remote-sessions/{sessionId}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.Close(ctx, c.Actor, c.CorrelationID, c.R.PathValue("sessionId")); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
	}
}
