package httpx

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

// AuthenticateDeviceUpload Nest `DeviceUploadGuard`: ikkilik yuklash (`PUT .../content`). Imzo bo‘sh tana ustida (yo‘lda yozuv id’si
// bor), tana oqimi o‘qilmaydi: u handler’da e’londagi o‘lcham va SHA-256 bilan solishtiriladi. Faqat shunday yo‘lda ishlatiladi.
func (c *Ctx) AuthenticateDeviceUpload() (deviceauth.Device, bool) {
	ctx, cancel := Work(c)
	defer cancel()
	device, err := deviceauth.VerifyUpload(ctx, c.DB, c.R, time.Now())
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

// MeshWindow MeshCentral javobini kutadigan so‘rovning muddati: serverning 10 s yozish muddati MeshCentral so‘rovining 10 s
// chegarasidan oldin tugaydi va javob (yoki 503) mijozga yetmaydi. `WorkTimeout` (30 s) va javobni yozishni qoplaydi.
const MeshWindow = time.Minute

// Stretch katta yuklash yoki yuklab olish uchun server o‘qish va yozish muddatini d gacha uzaytiradi (server standarti 10 s).
// Faqat imzo yoki sessiya tekshirilgandan keyin chaqiriladi.
func Stretch(w http.ResponseWriter, d time.Duration) {
	rc := http.NewResponseController(w)
	deadline := time.Now().Add(d)
	_ = rc.SetReadDeadline(deadline)
	_ = rc.SetWriteDeadline(deadline)
}

// Binary Nest controller `binary(req)`: Content-Type aynan `application/octet-stream` bo‘lishi kerak (parametrsiz).
func Binary(r *http.Request) bool {
	values := r.Header.Values("Content-Type")
	return len(values) == 1 && values[0] == "application/octet-stream"
}

// EncodeURIComponent JS `encodeURIComponent`: A–Z a–z 0–9 va `-_.!~*'()` o‘z holicha, qolgan UTF-8 baytlar `%XX` (katta harf).
func EncodeURIComponent(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
			continue
		}
		fmt.Fprintf(&b, "%%%02X", c)
	}
	return b.String()
}

// Attachment Nest `attachment(file)`: doim yuklab olinadi, brauzerda hech qachon ochilmaydi.
func Attachment(name string) string {
	return "attachment; filename*=UTF-8''" + EncodeURIComponent(name)
}

// Inline: brauzerda joyida ko‘rsatiladi (panel imtihon videosini `<video>`da ijro etadi). Yuklab olish havolasi
// `download` atributi bilan baribir yuklaydi, shuning uchun ikkala holat ham ishlaydi.
func Inline(name string) string {
	return "inline; filename*=UTF-8''" + EncodeURIComponent(name)
}

// FileMeta oqim sarlavhalari (Nest `StreamableFile` options). Disposition bo‘sh bo‘lsa yuborilmaydi.
type FileMeta struct {
	ContentType, Disposition string
	Length                   int64
}

// SendStream Nest `StreamableFile`: Content-Type, Content-Disposition va Content-Length, tana oqim bilan (xotiraga olinmaydi).
// Range, ETag va Accept-Ranges yo‘q (Nest ham ularni bermaydi: `Range` so‘ralsa ham to‘liq 200). HEAD’da tanasiz.
func SendStream(w http.ResponseWriter, r *http.Request, body io.Reader, m FileMeta) {
	h := w.Header()
	h.Set("Content-Type", m.ContentType)
	if m.Disposition != "" {
		h.Set("Content-Disposition", m.Disposition)
	}
	h.Set("Content-Length", strconv.FormatInt(m.Length, 10))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	// Mijoz uzilsa yoki fayl qisqa bo‘lsa javob yarim qoladi (Nest ham oqimni shunday uzadi); ulanishni to‘g‘ri yopish uchun
	// handler qaytadi, server Content-Length yetmaganini ko‘rib ulanishni yopadi.
	if _, err := io.Copy(w, body); err != nil && !errors.Is(err, context.Canceled) {
		log.Printf("[%s] fayl oqimi uzildi: %v", h.Get(CorrelationHeader), err)
	}
}

// SendSeekable diskdagi tayyor faylni bayt oralig‘i bilan beradi (`Range` — 206 yoki 416, `Accept-Ranges`, kuchli ETag): video pleyer
// istalgan joyga o‘ta oladi va uzilgan oqimni davom ettiradi. HEAD’da tanasiz. etag qo‘shtirnoqsiz.
func SendSeekable(w http.ResponseWriter, r *http.Request, file io.ReadSeeker, contentType, disposition, etag string) {
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Set("Content-Disposition", disposition)
	h.Set("ETag", `"`+etag+`"`)
	http.ServeContent(w, r, "", time.Time{}, file)
}

// SendFileMissing Nest StreamableFile `errorHandler`: oqim sarlavhadan oldin ochilmasa (fayl diskda yo‘q) 400 `Bad Request` matni,
// Content-Disposition qoladi, Content-Type `…; charset=utf-8` bo‘ladi va Express ETag qo‘shadi. Yo‘l javobga chiqmaydi.
func SendFileMissing(w http.ResponseWriter, r *http.Request, m FileMeta) {
	const text = "Bad Request"
	h := w.Header()
	h.Set("Content-Type", m.ContentType+"; charset=utf-8")
	if m.Disposition != "" {
		h.Set("Content-Disposition", m.Disposition)
	}
	sum := sha1.Sum([]byte(text))
	h.Set("ETag", fmt.Sprintf(`W/"%x-%s"`, len(text), base64.RawStdEncoding.EncodeToString(sum[:])))
	h.Set("Content-Length", strconv.Itoa(len(text)))
	w.WriteHeader(http.StatusBadRequest)
	if r.Method != http.MethodHead {
		io.WriteString(w, text)
	}
}
