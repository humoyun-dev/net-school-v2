package media

import (
	"context"
	"database/sql"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Deps media yo‘llari uchun bog‘liqliklar. Config nil bo‘lsa ekran uzatish o‘chiq. Rooms nil bo‘lsa Twirp/HTTP ishlatiladi.
type Deps struct {
	DB           *sql.DB
	Now          func() time.Time
	Config       *Config
	Rooms        RoomService
	PublicOrigin string
	// Signal /rtc proksisi (Config nil bo‘lmasa kerak). Chaqiruvchi to‘xtatishda Close qiladi.
	Signal *Signal
}

// Routes media.controller.ts dan ko‘rsatuv yo‘llari va `GET /device/show[/status]` (qurilma).
func Routes(d Deps) []httpx.Route {
	rooms := d.Rooms
	if rooms == nil && d.Config != nil {
		rooms = &HTTPRooms{Config: *d.Config}
	}
	s := &Service{DB: d.DB, Now: d.Now, Config: d.Config, Rooms: rooms, PublicOrigin: d.PublicOrigin}
	routes := []httpx.Route{
		// media.controller.ts `info`: sessiyali har foydalanuvchi uchun, ekran uzatish yoqilganmi.
		{Method: "GET", Pattern: "/api/v1/media", Handle: info(d.Config != nil)},
		{Method: "POST", Pattern: "/api/v1/lessons/{lessonId}/show", Handle: start(s)},
		{Method: "POST", Pattern: "/api/v1/lessons/{lessonId}/show/renew", Handle: showID(s.Renew)},
		{Method: "DELETE", Pattern: "/api/v1/lessons/{lessonId}/show", Handle: showID(s.Stop)},
		{Method: "GET", Pattern: "/api/v1/device/show", Device: true, Handle: watch(s)},
		{Method: "GET", Pattern: "/api/v1/device/show/status", Device: true, Handle: status(s)},
	}
	if d.Config != nil {
		signal := d.Signal
		if signal == nil {
			signal = NewSignal(*d.Config)
		}
		// Nest SignalProxy faqat `config.media` bo‘lsa yo‘lni ulaydi; WS bo‘lmagan so‘rov Mux’da 404 oladi.
		routes = append(routes,
			httpx.Route{Method: "GET", Pattern: "/rtc", Public: true, Handle: signal.handle},
			httpx.Route{Method: "GET", Pattern: "/rtc/{rest...}", Public: true, Handle: signal.handle})
	}
	return routes
}

func info(enabled bool) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Enabled bool `json:"enabled"`
		}{enabled})
	}
}

// noStore Nest `@Header('Cache-Control', 'no-store')`: guard’dan keyin, handler’dan oldin qo‘yiladi, shuning uchun handler xatolariga ham chiqadi.
func noStore(c *httpx.Ctx) { c.W.Header().Set("Cache-Control", "no-store") }

func start(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		noStore(c)
		// `startShowRequestSchema` = strictObject({ deviceId: uuid().optional() }), `body ?? {}`.
		b, ok := httpx.ReadOptionalBody(c)
		var device *string
		if ok && b.Within("deviceId") {
			if _, present := b["deviceId"]; present {
				id, valid := b.Str("deviceId")
				ok = valid && httpx.StrictUUID(id)
				device = &id
			}
		} else {
			ok = false
		}
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		started, err := s.Start(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), device)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, started)
	}
}

// queryShowID `showIdRequestSchema` = strictObject({ showId: uuid() }) so‘rov satri ustida: ortiqcha yoki takroriy kalit yaroqsiz.
func queryShowID(c *httpx.Ctx) (string, bool) {
	query := httpx.ParseQuery(c.R.URL.RawQuery)
	values := query["showId"]
	return firstOr(values), len(query) == 1 && len(values) == 1 && httpx.StrictUUID(values[0])
}

func firstOr(values []string) string {
	if len(values) == 0 {
		return ""
	}
	return values[0]
}

// showID renew va stop: ikkalasi ham 204 va bir xil so‘rov shakli.
func showID(call func(ctx context.Context, a *access.Actor, corr, lessonID, showID string) error) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		id, ok := queryShowID(c)
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		if err := call(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), id); err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.WriteHeader(http.StatusNoContent)
	}
}

func watch(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		device, ok := c.AuthenticateDevice()
		if !ok {
			return
		}
		noStore(c)
		var expected *string
		if query := httpx.ParseQuery(c.R.URL.RawQuery); query["showId"] != nil {
			id, valid := queryShowIDOnly(query["showId"])
			if !valid {
				httpx.Respond(c, httpx.Validation)
				return
			}
			expected = &id
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		granted, err := s.Watch(ctx, device, expected)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, granted)
	}
}

func status(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		device, ok := c.AuthenticateDevice()
		if !ok {
			return
		}
		noStore(c)
		ctx, cancel := httpx.Work(c)
		defer cancel()
		current, err := s.Status(ctx, device)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, current)
	}
}

// queryShowIDOnly `parseBody(showIdRequestSchema, { showId: expected })`: boshqa so‘rov kalitlari bu yerda e’tiborga olinmaydi.
func queryShowIDOnly(values []string) (string, bool) {
	return firstOr(values), len(values) == 1 && httpx.StrictUUID(values[0])
}
