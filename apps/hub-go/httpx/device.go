package httpx

import (
	"bytes"
	"errors"
	"io"
	"log"
	"mime"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

// AuthenticateDevice Nest `DeviceAuthGuard` (Companion imzosi). Muvaffaqiyatsiz bo‘lsa javob yozilgan va ok=false.
// JSON parser o‘qimagan tana (JSON bo‘lmagan Content-Type yoki boshqa charset) imzoga kirmaydi: bunday so‘rov 401.
// Qurilma yo‘llarida cookie va Origin tekshirilmaydi (Route.Device).
func (c *Ctx) AuthenticateDevice() (deviceauth.Device, bool) {
	body := []byte{}
	if c.R.ContentLength != 0 {
		media, params, err := mime.ParseMediaType(c.R.Header.Get("Content-Type"))
		charset := strings.ToLower(params["charset"])
		if err != nil || media != "application/json" || charset != "" && charset != "utf-8" {
			Fail(c.W, c.R, "unauthenticated", "", "")
			return deviceauth.Device{}, false
		}
		if body, err = io.ReadAll(io.LimitReader(c.R.Body, BodyLimit+1)); err != nil {
			Fail(c.W, c.R, "unauthenticated", "", "")
			return deviceauth.Device{}, false
		}
		c.R.Body = io.NopCloser(bytes.NewReader(body)) // handler tanani (masalan, tasdiqni) qayta o‘qiydi
	}
	ctx, cancel := Work(c)
	defer cancel()
	device, err := deviceauth.Verify(ctx, c.DB, c.R, body, time.Now())
	switch {
	case err == nil:
		return device, true
	case errors.Is(err, deviceauth.ErrUnauthenticated):
		Fail(c.W, c.R, "unauthenticated", "", "")
	default:
		log.Printf("[%s] qurilma imzosi tekshirilmadi: %v", c.CorrelationID, err)
		Fail(c.W, c.R, "internal", "", "")
	}
	return deviceauth.Device{}, false
}
