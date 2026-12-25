package policy

import (
	"database/sql"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
)

// uploadWindow oboi rasmi yuklash va yuklab olish uchun server o‘qish/yozish muddati (standart 10 s dan uzoq).
const uploadWindow = 5 * time.Minute

// Deps policy yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti. FilesDir bo‘sh bo‘lsa oboi rasmi o‘chiq.
type Deps struct {
	DB         *sql.DB
	Now        func() time.Time
	FilesDir   string
	Extensions Extensions
}

// Service policy yo‘llari ishlatadigan servisni yig‘adi (bir xil sozlama bilan boshqa paketlar ham ishlatadi).
func (d Deps) Service() *Service {
	return &Service{DB: d.DB, Now: d.Now, FilesDir: d.FilesDir, Extensions: d.Extensions}
}

// Routes policy.controller.ts, suspension.controller.ts, device-policy.controller.ts va wallpaper.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := d.Service()
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/policies/baseline", Handle: func(c *httpx.Ctx) {
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.GetBaseline(ctx, c.Actor, c.CorrelationID, site)
			reply(c, http.StatusOK, out, err)
		}},
		{Method: "GET", Pattern: "/api/v1/policies/baseline/impact", Handle: func(c *httpx.Ctx) {
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			n, err := s.Impact(ctx, c.Actor, c.CorrelationID, site)
			reply(c, http.StatusOK, struct {
				DeviceCount int `json:"deviceCount"`
			}{n}, err)
		}},
		{Method: "GET", Pattern: "/api/v1/policies/apps", Handle: func(c *httpx.Ctx) {
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			apps, err := s.Apps(ctx, c.Actor, c.CorrelationID, site)
			reply(c, http.StatusOK, struct {
				Apps []AppSummary `json:"apps"`
			}{apps}, err)
		}},
		{Method: "PUT", Pattern: "/api/v1/policies/baseline", Handle: func(c *httpx.Ctx) {
			// Nest tartibi: siteId, If-Match, tana, confirmDeviceCount, so‘ng xizmat (ruxsat).
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			expected, ok := parseIfMatch(c.R.Header.Values("If-Match"))
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			var b httpx.Body
			if httpx.DecodeBody(c.R, httpx.BodyLimit, &b) != nil {
				httpx.Respond(c, httpx.Validation)
				return
			}
			doc, ok := ParseBaselineDocument(b)
			confirm, ok2 := confirmQuery(c)
			if !ok || !ok2 {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, v, err := s.PutBaseline(ctx, c.Actor, c.CorrelationID, site, expected, doc, confirm)
			reply(c, status, v, err)
		}},
		{Method: "GET", Pattern: "/api/v1/policies/baseline/versions", Handle: func(c *httpx.Ctx) {
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			versions, err := s.ListBaseline(ctx, c.Actor, c.CorrelationID, site)
			reply(c, http.StatusOK, struct {
				Versions []*Version `json:"versions"`
			}{versions}, err)
		}},
		{Method: "POST", Pattern: "/api/v1/policies/baseline/versions/{id}/restore", Handle: func(c *httpx.Ctx) {
			expected, ok := parseIfMatch(c.R.Header.Values("If-Match"))
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			confirm, ok := confirmQuery(c)
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, v, err := s.Restore(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"), expected, confirm)
			reply(c, status, v, err)
		}},
		{Method: "GET", Pattern: "/api/v1/policies/status", Handle: func(c *httpx.Ctx) {
			query := httpx.ParseQuery(c.R.URL.RawQuery)
			// `typeof roomId === 'string' && roomId !== ''`: takroriy kalit massiv bo‘ladi, ya’ni xona emas.
			var room, site *string
			if v := query["roomId"]; len(v) == 1 && v[0] != "" {
				room = &v[0]
			} else {
				var ok bool
				if site, ok = siteQuery(c); !ok {
					return
				}
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			devices, err := s.Status(ctx, c.Actor, c.CorrelationID, room, site)
			reply(c, http.StatusOK, struct {
				Devices []DeviceStatus `json:"devices"`
			}{devices}, err)
		}},
		{Method: "POST", Pattern: "/api/v1/policies/app-block-suspensions", Handle: func(c *httpx.Ctx) {
			key, ok := idempotency.KeyOf(c.R.Header)
			if !ok {
				httpx.Respond(c, &httpx.APIError{Code: "validation_failed", Message: "Idempotency-Key header is required"})
				return
			}
			var b httpx.Body
			in, ok := SuspensionInput{}, httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
			if ok {
				in, ok = ParseSuspension(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			status, body, err := s.CreateSuspension(ctx, c.Actor, c.CorrelationID, key, in)
			reply(c, status, body, err)
		}},
		{Method: "GET", Pattern: "/api/v1/policies/app-block-suspensions", Handle: func(c *httpx.Ctx) {
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			list, err := s.ListSuspensions(ctx, c.Actor, c.CorrelationID, site)
			reply(c, http.StatusOK, struct {
				Suspensions []Suspension `json:"suspensions"`
			}{list}, err)
		}},
		{Method: "POST", Pattern: "/api/v1/policies/app-block-suspensions/{id}/cancel", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			v, err := s.CancelSuspension(ctx, c.Actor, c.CorrelationID, c.R.PathValue("id"))
			reply(c, http.StatusOK, v, err)
		}},
		{Method: "POST", Pattern: "/api/v1/policies/wallpaper-image", Handle: func(c *httpx.Ctx) {
			// Panel: tana — rasmning o‘zi (JSON parser unga tegmaydi).
			if !httpx.Binary(c.R) {
				httpx.Respond(c, httpx.Validation)
				return
			}
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			httpx.Stretch(c.W, uploadWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			image, err := s.UploadWallpaper(ctx, c.Actor, c.CorrelationID, site, c.R.Body)
			reply(c, http.StatusCreated, image, err)
		}},
		{Method: "GET", Pattern: "/api/v1/policies/wallpaper-image/{sha256}", Handle: func(c *httpx.Ctx) {
			site, ok := siteQuery(c)
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			file, err := s.WallpaperForPanel(ctx, c.Actor, c.CorrelationID, site, c.R.PathValue("sha256"))
			sendImage(c, file, err)
		}},
		{Method: "GET", Pattern: "/api/v1/device/policy", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.DevicePolicy(ctx, device)
			reply(c, http.StatusOK, out, err)
		}},
		{Method: "PUT", Pattern: "/api/v1/device/policy/receipt", Device: true, Handle: receipt(s, "companion", false)},
		{Method: "GET", Pattern: "/api/v1/device/helper/policy", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			out, err := s.HelperPolicy(ctx, device)
			reply(c, http.StatusOK, out, err)
		}},
		{Method: "PUT", Pattern: "/api/v1/device/helper/policy/receipt", Device: true, Handle: receipt(s, "helper", true)},
		{Method: "PUT", Pattern: "/api/v1/device/helper/apps", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			var b httpx.Body
			var apps []DeviceApp
			if ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil; ok {
				apps, ok = ParseDeviceApps(b)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.RecordApps(ctx, device, apps); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "GET", Pattern: "/api/v1/device/wallpaper/{sha256}", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			file, err := s.WallpaperForDevice(ctx, device, c.R.PathValue("sha256"))
			sendImage(c, file, err)
		}},
		{Method: "GET", Pattern: "/api/v1/lessons/{lessonId}/policy", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			current, err := s.GetLesson(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"))
			reply(c, http.StatusOK, struct {
				Current *Version `json:"current"`
			}{current}, err)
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
			reply(c, status, v, err)
		}},
	}
}

// reply xato bo‘lsa konvert, aks holda JSON.
func reply(c *httpx.Ctx, status int, body any, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	httpx.SendJSON(c.W, c.R, status, body)
}

// receipt PUT .../policy/receipt (204): Companion va helper bir xil tana, lekin imzo kaliti boshqa (ADR 0014).
func receipt(s *Service, reporter string, helper bool) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		auth := c.AuthenticateDevice
		if helper {
			auth = c.AuthenticateHelper
		}
		device, ok := auth()
		if !ok {
			return
		}
		var b httpx.Body
		var r *Receipt
		if ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil; ok {
			r, ok = ParseReceipt(b)
		}
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		if err := s.RecordReceipt(ctx, device, reporter, r, c.CorrelationID); err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.WriteHeader(http.StatusNoContent)
	}
}

// sendImage Nest `StreamableFile(stream, { type, length })`: faqat Content-Type va Content-Length.
func sendImage(c *httpx.Ctx, file *WallpaperFile, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	meta := httpx.FileMeta{ContentType: file.ContentType, Length: file.Size}
	f, err := os.Open(file.Path)
	if err != nil {
		httpx.SendFileMissing(c.W, c.R, meta)
		return
	}
	defer f.Close()
	httpx.Stretch(c.W, uploadWindow)
	httpx.SendStream(c.W, c.R, f, meta)
}

// siteQuery `parseSiteId(siteId)`: yo‘q yoki bo‘sh — null; satr bo‘lmasa (takroriy kalit) yoki UUID bo‘lmasa validation_failed (javob yozilgan).
func siteQuery(c *httpx.Ctx) (*string, bool) {
	values := httpx.ParseQuery(c.R.URL.RawQuery)["siteId"]
	switch {
	case len(values) == 0 || len(values) == 1 && values[0] == "":
		return nil, true
	case len(values) == 1 && httpx.IsUUID(values[0]):
		return &values[0], true
	}
	httpx.Respond(c, httpx.Validation)
	return nil, false
}

var confirmCount = regexp.MustCompile(`^[0-9]{1,9}$`)

// confirmQuery `parseConfirmCount(confirmDeviceCount)`: yo‘q — nil; 1–9 raqam; boshqasi validation_failed.
func confirmQuery(c *httpx.Ctx) (*int, bool) {
	values := httpx.ParseQuery(c.R.URL.RawQuery)["confirmDeviceCount"]
	if len(values) == 0 {
		return nil, true
	}
	if len(values) != 1 || !confirmCount.MatchString(values[0]) {
		return nil, false
	}
	n, _ := strconv.Atoi(values[0])
	return &n, true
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
