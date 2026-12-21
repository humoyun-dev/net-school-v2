package recordings

import (
	"database/sql"
	"net/http"
	"os"
	"regexp"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// transferWindow katta segment yuklash va yuklab olish uchun server o‘qish/yozish muddati (standart 10 s dan uzoq).
const transferWindow = 30 * time.Minute

// rangeMax kompyuter bo‘yicha ko‘rinish: bir so‘rovda ko‘pi bilan 2 kun (panel bir kunni so‘raydi).
const rangeMax = 2 * day

const int32Max = 2_147_483_647

// Deps yozuv yo‘llari uchun bog‘liqliklar. Store nil bo‘lsa admin ro‘yxatlari bo‘sh.
type Deps struct {
	DB    *sql.DB
	Now   func() time.Time
	Store *Store
}

// Routes recordings.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now, Store: d.Store}
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/device/recordings", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			var b httpx.Body
			var in DeclareInput
			if ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil; ok {
				in, ok = ParseDeclare(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			id, err := s.Declare(ctx, device, in)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusCreated, struct {
				ID string `json:"id"`
			}{id})
		}},
		{Method: "PUT", Pattern: "/api/v1/device/recordings/{id}/content", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDeviceUpload()
			if !ok {
				return
			}
			if !httpx.Binary(c.R) {
				httpx.Respond(c, httpx.Validation)
				return
			}
			httpx.Stretch(c.W, transferWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.Receive(ctx, device, c.R.PathValue("id"), c.R.ContentLength, c.R.Body); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/recordings", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			lessons, err := s.OfRoom(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"))
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, lessons)
		}},
		{Method: "GET", Pattern: "/api/v1/devices/{deviceId}/recordings", Handle: func(c *httpx.Ctx) {
			from, to, ok := parseRange(c.R)
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.OfDevice(ctx, c.Actor, c.CorrelationID, c.R.PathValue("deviceId"), from, to)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, out)
		}},
		{Method: "GET", Pattern: "/api/v1/recordings/{id}/content", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			file, err := s.View(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			// Doim yuklab olinadi, brauzerda hech qachon ochilmaydi (MP4 ham, WebM ham `application/octet-stream`).
			meta := httpx.FileMeta{ContentType: "application/octet-stream", Disposition: httpx.Attachment(file.Name), Length: file.Size}
			f, err := os.Open(file.Path)
			if err != nil {
				httpx.SendFileMissing(c.W, c.R, meta)
				return
			}
			defer f.Close()
			httpx.Stretch(c.W, transferWindow)
			httpx.SendStream(c.W, c.R, f, meta)
		}},
	}
}

// zod `z.iso.datetime({ offset: true })` (4.6): sana (kabisa yil bilan), soniyali vaqt va `Z` yoki `±HH:MM`.
var datetimeRE = regexp.MustCompile(`^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$`)

// ParseDateTime sxema regex’i va JS `new Date(...)` (millisekundgacha kesiladi).
func ParseDateTime(s string) (time.Time, bool) {
	if !datetimeRE.MatchString(s) {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, s)
	return t.UTC().Truncate(time.Millisecond), err == nil
}

// parseRange `rangeSchema`: from < to va ko‘pi bilan 2 kun. Takroriy kalit massiv bo‘ladi, ya’ni satr emas.
func parseRange(r *http.Request) (from, to time.Time, ok bool) {
	q := httpx.ParseQuery(r.URL.RawQuery)
	if len(q["from"]) != 1 || len(q["to"]) != 1 {
		return from, to, false
	}
	from, ok1 := ParseDateTime(q["from"][0])
	to, ok2 := ParseDateTime(q["to"][0])
	return from, to, ok1 && ok2 && to.After(from) && to.Sub(from) <= rangeMax
}

// ParseDeclare contracts `declareRecordingRequestSchema` (qat’iy): faqat indikatorli Companion (`visible-lesson`); chegara — Postgres integer.
func ParseDeclare(b httpx.Body) (DeclareInput, bool) {
	var in DeclareInput
	if !b.Exactly([]string{"lessonId", "captureMode", "seq", "startedAt", "durationMs", "size", "sha256"}) {
		return in, false
	}
	lesson, ok1 := b.Str("lessonId")
	mode, ok2 := b.Str("captureMode")
	started, ok3 := b.Str("startedAt")
	sha, ok4 := b.Str("sha256")
	seq, ok5 := httpx.Int(b["seq"])
	duration, ok6 := httpx.Int(b["durationMs"])
	size, ok7 := httpx.Int(b["size"])
	at, ok8 := ParseDateTime(started)
	if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || !ok6 || !ok7 || !ok8 || !httpx.StrictUUID(lesson) || mode != "visible-lesson" ||
		!sha256Hex.MatchString(sha) || seq < 0 || seq > int32Max || duration < 1 || duration > int32Max || size < 1 || size > int32Max {
		return in, false
	}
	return DeclareInput{LessonID: lesson, SHA256: sha, Seq: seq, DurationMs: duration, Size: size, StartedAt: at}, true
}

var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)
