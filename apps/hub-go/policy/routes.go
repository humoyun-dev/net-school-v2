package policy

import (
	"database/sql"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Deps policy yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti.
type Deps struct {
	DB  *sql.DB
	Now func() time.Time
}

// Routes policy.controller.ts dan hozircha faqat dars qatlami.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now}
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/lessons/{lessonId}/policy", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			current, err := s.GetLesson(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"))
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
				Current *Version `json:"current"`
			}{current})
		}},
		{Method: "PUT", Pattern: "/api/v1/lessons/{lessonId}/policy", Handle: func(c *httpx.Ctx) {
			// Nest tartibi: If-Match, so‘ng tana, so‘ng xizmat (ruxsat).
			expected, ok := parseIfMatch(c.R.Header.Values("If-Match"))
			var doc LessonDocument
			if ok {
				var b httpx.Body
				if httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil {
					doc, ok = ParseLessonDocument(b)
				} else {
					ok = false
				}
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, v, err := s.PutLesson(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), expected, doc)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, status, v)
		}},
	}
}

var ifMatchValue = regexp.MustCompile(`^[0-9]{1,9}$`)

// parseIfMatch policy.service.ts `parseIfMatch`: bir yoki bir nechta sarlavha ", " bilan qo‘shiladi, JS trim’dan keyin 1–9 raqam.
func parseIfMatch(values []string) (int, bool) {
	value := httpx.JSTrim(strings.Join(values, ", "))
	if len(values) == 0 || !ifMatchValue.MatchString(value) {
		return 0, false
	}
	n, _ := strconv.Atoi(value)
	return n, true
}
