package httpx

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

// AuthenticateDevice Nest `DeviceAuthGuard` (Companion imzosi). Muvaffaqiyatsiz bo‘lsa javob yozilgan va ok=false.
// JSON parser o‘qimagan tana (JSON bo‘lmagan Content-Type yoki boshqa charset) imzoga kirmaydi: bunday so‘rov 401.
// Qurilma yo‘llarida cookie va Origin tekshirilmaydi (Route.Device).
func (c *Ctx) AuthenticateDevice() (deviceauth.Device, bool) {
	return c.authenticateDevice(deviceauth.Verify)
}

// AuthenticateHelper Nest `HelperAuthGuard` (OS helper imzosi, `X-Ns-Signer: helper`); tana qoidasi AuthenticateDevice bilan bir xil.
func (c *Ctx) AuthenticateHelper() (deviceauth.Device, bool) {
	return c.authenticateDevice(deviceauth.VerifyHelper)
}

func (c *Ctx) authenticateDevice(verify func(context.Context, *sql.DB, *http.Request, []byte, time.Time) (deviceauth.Device, error)) (deviceauth.Device, bool) {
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
	device, err := verify(ctx, c.DB, c.R, body, time.Now())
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

// AuthenticateDeviceRaw Nest `raw({ type, limit })` + `DeviceAuthGuard`: mediaType tanasi (masalan, `image/jpeg`) limit
// baytgacha buferlanadi va imzo aynan shu baytlar ustida tekshiriladi. Parser guard’dan oldin ishlaydi: limitdan katta
// tana imzosiz ham 413, boshqa Content-Type va tanasiz so‘rov esa oddiy AuthenticateDevice yo‘liga tushadi (body nil).
// JSON limit (BodyLimit) bu yo‘lga tegmaydi: Mux faqat `application/json` ni buferlaydi.
func (c *Ctx) AuthenticateDeviceRaw(mediaType string, limit int64) (device deviceauth.Device, body []byte, ok bool) {
	media, _, err := mime.ParseMediaType(c.R.Header.Get("Content-Type"))
	hasBody := c.R.ContentLength != 0 || len(c.R.TransferEncoding) != 0
	if err != nil || media != mediaType || !hasBody {
		device, ok = c.AuthenticateDevice()
		return device, nil, ok
	}
	if enc := strings.ToLower(strings.Join(c.R.Header.Values("Content-Encoding"), ", ")); enc != "" && enc != "identity" {
		Fail(c.W, c.R, "internal", "", "") // body-parser 415 beradi, Nest uni 500 qiladi (readJSON bilan bir xil)
		return deviceauth.Device{}, nil, false
	}
	if c.R.ContentLength > limit {
		failBody(c.W, c.R, ErrTooLarge)
		return deviceauth.Device{}, nil, false
	}
	if body, err = io.ReadAll(io.LimitReader(c.R.Body, limit+1)); err != nil {
		failBody(c.W, c.R, ErrInvalid)
		return deviceauth.Device{}, nil, false
	}
	if int64(len(body)) > limit {
		failBody(c.W, c.R, ErrTooLarge)
		return deviceauth.Device{}, nil, false
	}
	ctx, cancel := Work(c)
	defer cancel()
	device, err = deviceauth.Verify(ctx, c.DB, c.R, body, time.Now())
	switch {
	case err == nil:
		return device, body, true
	case errors.Is(err, deviceauth.ErrUnauthenticated):
		Fail(c.W, c.R, "unauthenticated", "", "")
	default:
		log.Printf("[%s] qurilma imzosi tekshirilmadi: %v", c.CorrelationID, err)
		Fail(c.W, c.R, "internal", "", "")
	}
	return deviceauth.Device{}, nil, false
}
