package recordings

import (
	"database/sql"
	"net/http"
	"os"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
)

// transferWindow katta segment yuklash va yuklab olish uchun server o‘qish/yozish muddati (standart 10 s dan uzoq).
const transferWindow = 30 * time.Minute

// rangeMax bir so‘rovda ko‘pi bilan 31 kun: bir necha kun to‘xtatilmagan imtihon ham bitta video bo‘lib ochilsin.
const rangeMax = 31 * day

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
				// dbb4a09 Companion `captureMode` yubormaydi. Bo‘lak qabul qilinmaydi, lekin javob 409: o‘sha klient 400 da faylni
				// diskdan o‘chiradi, 409 da saqlab, 30 s gacha oraliqda qayta uradi (recordings.controller.ts bilan bir xil).
				_, hasSum := b["sha256"]
				if _, hasMode := b["captureMode"]; hasSum && !hasMode {
					httpx.Respond(c, &httpx.APIError{Code: "capability_unavailable", Message: "Recording requires a newer Companion"})
					return
				}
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
		{Method: "POST", Pattern: "/api/v1/exam-recordings", Handle: func(c *httpx.Ctx) {
			var b httpx.Body
			in, ok := ExamInput{}, httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
			if ok {
				in, ok = parseExam(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.SetExam(ctx, c.Actor, c.CorrelationID, in)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, out)
		}},
		{Method: "GET", Pattern: "/api/v1/exam-recordings", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.ExamRecordings(ctx, c.Actor)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, out)
		}},
		{Method: "GET", Pattern: "/api/v1/devices/{deviceId}/recording.mp4", Handle: func(c *httpx.Ctx) {
			from, to, ok := parseRange(c.R)
			q := httpx.ParseQuery(c.R.URL.RawQuery)
			var lessonID *string
			if ids, has := q["lessonId"]; has && ok {
				lessonID, ok = &ids[0], len(ids) == 1 && httpx.StrictUUID(ids[0])
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			// So‘rovning o‘z konteksti: mijoz ketsa birlashtirish to‘xtaydi. Yozish muddati oldindan uzayadi: HTTP/2 da tugagan muddat
			// (standart 10 s) oqimni uzadi, keyin uzaytirib bo‘lmaydi. Ortiqcha daqiqa — chegaraga yetgan birlashtirish xatosi javobga yetsin.
			httpx.Stretch(c.W, transferWindow+time.Minute)
			video, err := s.Merge(c.R.Context(), c.Actor, c.CorrelationID, c.R.PathValue("deviceId"), lessonID, from, to, q["from"][0])
			if err != nil {
				// Kontekst hub to‘xtayotganda ham bekor bo‘ladi, mijoz esa hali ulangan: javobsiz qolsa bo‘sh 200 olardi.
				httpx.Respond(c, err)
				return
			}
			defer video.File.Close()
			httpx.Stretch(c.W, transferWindow)
			// Panelda joyida ijro etiladi (inline); yuklab olish havolasi `download` bilan ishlaydi.
			httpx.SendSeekable(c.W, c.R, video.File, "video/"+video.Extension, httpx.Inline(video.Name), video.Key)
		}},
	}
}

// parseExam contracts `examRecordingRequestSchema`: {scope, enabled, confirmDeviceCount?}.
func parseExam(b httpx.Body) (ExamInput, bool) {
	if !b.Exactly([]string{"scope", "enabled"}) && !b.Exactly([]string{"scope", "enabled", "confirmDeviceCount"}) {
		return ExamInput{}, false
	}
	scope, ok := power.ParseScope(b["scope"])
	if !ok {
		return ExamInput{}, false
	}
	enabled, ok := b.Bool("enabled")
	if !ok {
		return ExamInput{}, false
	}
	in := ExamInput{Scope: scope, Enabled: enabled}
	if raw, has := b["confirmDeviceCount"]; has {
		n, ok := httpx.Int(raw)
		if !ok || n < 0 {
			return ExamInput{}, false
		}
		count := int(n)
		in.Confirm = &count
	}
	return in, true
}

// zod `z.iso.datetime({ offset: true })` (4.6): sana (kabisa yil bilan), soniyali vaqt va `Z` yoki `±HH:MM`.
// parseRange `rangeSchema`: from < to va ko‘pi bilan 31 kun. Takroriy kalit massiv bo‘ladi, ya’ni satr emas.
func parseRange(r *http.Request) (from, to time.Time, ok bool) {
	q := httpx.ParseQuery(r.URL.RawQuery)
	if len(q["from"]) != 1 || len(q["to"]) != 1 {
		return from, to, false
	}
	from, ok1 := httpx.ParseDateTime(q["from"][0])
	to, ok2 := httpx.ParseDateTime(q["to"][0])
	return from, to, ok1 && ok2 && to.After(from) && to.Sub(from) <= rangeMax
}

// ParseDeclare contracts `declareRecordingRequestSchema` (qat’iy): `visible-lesson` (lessonId bor) yoki `exam` (lessonId yo‘q, darssiz
// imtihon). lessonId faqat visible-lesson’da. Chegara — Postgres integer.
func ParseDeclare(b httpx.Body) (DeclareInput, bool) {
	var in DeclareInput
	_, hasLesson := b["lessonId"]
	allowed := []string{"captureMode", "seq", "startedAt", "durationMs", "size", "sha256"}
	if hasLesson {
		allowed = append(allowed, "lessonId")
	}
	if !b.Exactly(allowed) {
		return in, false
	}
	mode, ok2 := b.Str("captureMode")
	started, ok3 := b.Str("startedAt")
	sha, ok4 := b.Str("sha256")
	seq, ok5 := httpx.Int(b["seq"])
	duration, ok6 := httpx.Int(b["durationMs"])
	size, ok7 := httpx.Int(b["size"])
	at, ok8 := httpx.ParseDateTime(started)
	// lessonId ⟺ visible-lesson (refine).
	if !ok2 || !ok3 || !ok4 || !ok5 || !ok6 || !ok7 || !ok8 || (mode != "visible-lesson" && mode != "exam") ||
		(mode == "visible-lesson") != hasLesson || !httpx.IsSHA256Hex(sha) ||
		seq < 0 || seq > int32Max || duration < 1 || duration > int32Max || size < 1 || size > int32Max {
		return in, false
	}
	if hasLesson {
		lesson, ok1 := b.Str("lessonId")
		if !ok1 || !httpx.StrictUUID(lesson) {
			return in, false
		}
		in.LessonID = lesson
	}
	in.SHA256, in.Seq, in.DurationMs, in.Size, in.StartedAt = sha, seq, duration, size, at
	return in, true
}
