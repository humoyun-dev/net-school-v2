package lessons

import (
	"database/sql"
	"encoding/json"
	"math"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
)

// Deps lessons yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti; RecordingEnabled — RECORDINGS_ENABLED=true.
type Deps struct {
	DB               *sql.DB
	Now              func() time.Time
	RecordingEnabled bool
}

// Routes lessons.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now, RecordingEnabled: d.RecordingEnabled}
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/rooms/{roomId}/lessons", Handle: start(s)},
		{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/lessons/active", Handle: active(s)},
		{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/restart", Handle: roomRestart(s)},
		{Method: "POST", Pattern: "/api/v1/lessons/{lessonId}/restart", Handle: restartNow(s)},
		{Method: "DELETE", Pattern: "/api/v1/lessons/{lessonId}/restart", Handle: restartCancel(s)},
		{Method: "GET", Pattern: "/api/v1/lessons/{lessonId}", Handle: get(s)},
		{Method: "POST", Pattern: "/api/v1/lessons/{lessonId}/end", Handle: end(s)},
	}
}

// keyOf Nest `idempotencyKeyOf`: yo‘q yoki yaroqsiz sarlavha 400 va aniq xabar bilan.
func keyOf(c *httpx.Ctx) (string, bool) {
	key, ok := idempotency.KeyOf(c.R.Header)
	if !ok {
		httpx.Respond(c, &httpx.APIError{Code: "validation_failed", Message: "Idempotency-Key header is required"})
	}
	return key, ok
}

// parseStart `startLessonRequestSchema`: title (kesilgan, 1–100), recordingAuthorized, durationMinutes (5–480, butun).
func parseStart(b httpx.Body) (StartInput, bool) {
	var in StartInput
	if !b.Within("title", "recordingAuthorized", "durationMinutes") {
		return in, false
	}
	if _, ok := b["title"]; ok {
		title, ok := b.Str("title")
		title = httpx.JSTrim(title)
		if n := utf8.RuneCountInString(title); !ok || n < 1 || n > 100 {
			return in, false
		}
		in.Title = &title
	}
	if _, ok := b["recordingAuthorized"]; ok {
		v, ok := b.Bool("recordingAuthorized")
		if !ok {
			return in, false
		}
		in.RecordingAuthorized = &v
	}
	if raw, ok := b["durationMinutes"]; ok {
		var f float64
		if len(raw) == 0 || raw[0] == '"' || raw[0] == 'n' || json.Unmarshal(raw, &f) != nil || f != math.Trunc(f) || f < 5 || f > 480 {
			return in, false
		}
		n := int(f)
		in.DurationMinutes = &n
	}
	return in, true
}

func respondBody(c *httpx.Ctx, status int, body json.RawMessage, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	httpx.SendJSON(c.W, c.R, status, body)
}

func start(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		// Nest tartibi: kalit, so‘ng tana, so‘ng xizmat.
		key, ok := keyOf(c)
		if !ok {
			return
		}
		var b httpx.Body
		if httpx.DecodeBody(c.R, httpx.BodyLimit, &b) != nil {
			httpx.Respond(c, httpx.Validation)
			return
		}
		in, ok := parseStart(b)
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		status, body, err := s.Start(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"), key, in)
		respondBody(c, status, body, err)
	}
}

func active(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		lesson, err := s.Active(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Lesson *Lesson `json:"lesson"`
		}{lesson})
	}
}

func roomRestart(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		restart, err := s.RoomRestart(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Restart *Restart `json:"restart"`
		}{restart})
	}
}

func restartNow(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		key, ok := keyOf(c)
		if !ok {
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		status, body, err := s.RestartNow(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), key)
		respondBody(c, status, body, err)
	}
}

func restartCancel(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		if err := s.RestartCancel(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId")); err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.WriteHeader(http.StatusNoContent)
	}
}

func get(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		lesson, err := s.Get(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, lesson)
	}
}

func end(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		// Nest tartibi: tana (`body ?? {}`), so‘ng kalit, so‘ng xizmat.
		b, ok := httpx.ReadOptionalBody(c)
		var restart *bool
		if ok && b.Within("restart") {
			if _, present := b["restart"]; present {
				v, valid := b.Bool("restart")
				restart, ok = &v, valid
			}
		} else {
			ok = false
		}
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		key, ok := keyOf(c)
		if !ok {
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		status, body, err := s.End(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), key, restart)
		respondBody(c, status, body, err)
	}
}
