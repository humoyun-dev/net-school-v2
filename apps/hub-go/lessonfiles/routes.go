package lessonfiles

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// transferWindow katta fayl yuklash va yuklab olish uchun server o‘qish/yozish muddati (standart 10 s dan uzoq).
const transferWindow = 30 * time.Minute

// Deps dars fayllari yo‘llari uchun bog‘liqliklar. Store nil bo‘lsa `capability_unavailable`.
type Deps struct {
	DB       *sql.DB
	Now      func() time.Time
	Store    *Store
	Commands *commands.Service
}

var (
	fileNameChars = regexp.MustCompile(`^[^\p{Cc}\p{Cf}]+$`)
)

// validName contracts `fileNameSchema`: 1–200 belgi (kod nuqtasi), boshqaruv va yo‘nalish belgilarisiz (Cf: `.exe` ni `.docx` qilib
// ko‘rsata oladi).
func validName(s string) bool {
	n := utf8.RuneCountInString(s)
	return n >= 1 && n <= 200 && fileNameChars.MatchString(s)
}

// Routes lesson-files.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now, Store: d.Store, Commands: d.Commands}
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/lessons/{lessonId}/files", Handle: func(c *httpx.Ctx) {
			// Nest tartibi: so‘rov (name), keyin `binary(req)`, so‘ng xizmat (ruxsat).
			names := httpx.ParseQuery(c.R.URL.RawQuery)["name"]
			if len(names) != 1 || !validName(names[0]) || !httpx.Binary(c.R) {
				httpx.Respond(c, httpx.Validation)
				return
			}
			httpx.Stretch(c.W, transferWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			file, err := s.Share(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), names[0], c.R.Body)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusCreated, file)
		}},
		{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/lesson-files", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			lesson, files, err := s.OfRoom(ctx, c.Actor, c.R.PathValue("roomId"))
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
				LessonID *string `json:"lessonId"`
				Files    []File  `json:"files"`
			}{lesson, files})
		}},
		{Method: "DELETE", Pattern: "/api/v1/lesson-files/{fileId}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.Remove(ctx, c.Actor, c.CorrelationID, c.R.PathValue("fileId")); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "GET", Pattern: "/api/v1/lesson-files/{fileId}/content", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			file, err := s.Download(ctx, c.Actor, c.CorrelationID, c.R.PathValue("fileId"))
			send(c, file, err)
		}},
		{Method: "POST", Pattern: "/api/v1/device/files", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			var b httpx.Body
			var in DeclareInput
			if ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil; ok {
				in, ok = parseDeclare(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			declared, err := s.Declare(ctx, device, in)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusCreated, declared)
		}},
		{Method: "DELETE", Pattern: "/api/v1/device/files/{fileId}", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			// `@Query('lessonId') lessonId: string`: yo‘q yoki takroriy (massiv) bo‘lsa satr emas, ya’ni `scope_denied`.
			lesson := httpx.ParseQuery(c.R.URL.RawQuery)["lessonId"]
			ctx, cancel := httpx.Work(c)
			defer cancel()
			id := ""
			if len(lesson) == 1 {
				id = lesson[0]
			}
			if err := s.Discard(ctx, device, id, c.R.PathValue("fileId")); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "PUT", Pattern: "/api/v1/device/files/{fileId}/content", Device: true, Handle: func(c *httpx.Ctx) {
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
			if err := s.Receive(ctx, device, c.R.PathValue("fileId"), c.R.ContentLength, c.R.Body); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "GET", Pattern: "/api/v1/device/files/{fileId}", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			file, err := s.DeviceDownload(ctx, device, c.R.PathValue("fileId"))
			send(c, file, err)
		}},
	}
}

// send fayl oqimini yuboradi: doim yuklab olinadi, brauzerda hech qachon ochilmaydi. Fayl diskda yo‘q bo‘lsa Nest oqim xatosi.
func send(c *httpx.Ctx, file *Opened, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	meta := httpx.FileMeta{ContentType: "application/octet-stream", Disposition: httpx.Attachment(file.Name), Length: file.Size}
	f, err := os.Open(file.Path)
	if err != nil {
		httpx.SendFileMissing(c.W, c.R, meta)
		return
	}
	defer f.Close()
	httpx.Stretch(c.W, transferWindow)
	httpx.SendStream(c.W, c.R, f, meta)
}

// parseDeclare contracts `declareFileRequestSchema` (qat’iy): lessonId (ixtiyoriy, yuborilsa UUID), name, size (musbat butun), sha256.
func parseDeclare(b httpx.Body) (DeclareInput, bool) {
	var in DeclareInput
	if !b.Within("lessonId", "name", "size", "sha256") {
		return in, false
	}
	lesson, ok1 := "", true
	if _, sent := b["lessonId"]; sent {
		lesson, ok1 = b.Str("lessonId")
		ok1 = ok1 && httpx.StrictUUID(lesson)
	}
	name, ok2 := b.Str("name")
	sha, ok3 := b.Str("sha256")
	size, ok4 := httpx.Int(json.RawMessage(b["size"]))
	if !ok1 || !ok2 || !ok3 || !ok4 || !validName(name) || !httpx.IsSHA256Hex(sha) || size < 1 {
		return in, false
	}
	return DeclareInput{LessonID: lesson, Name: name, SHA256: sha, Size: size}, true
}
