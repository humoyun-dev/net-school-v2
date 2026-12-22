package httpx

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"slices"
	"strings"
)

// BodyLimit Nest’dagi umumiy `json({ limit: '64kb' })` chegarasi.
const BodyLimit = 64 << 10

var (
	ErrTooLarge    = errors.New("httpx: request body is too large")
	ErrInvalid     = errors.New("httpx: request body is invalid")
	errUnsupported = errors.New("httpx: unsupported body charset or encoding")
)

// readJSON body-parser json kabi faqat `application/json` tanasini o‘qiydi va strict rejimda tekshiradi.
// O‘qilgan baytlar r.Body ga qaytariladi: handler (masalan, qurilma imzosi) ularni qayta o‘qiydi.
// parsed=false: Nest tanani o‘qimaydi va req.body undefined bo‘ladi.
func readJSON(r *http.Request, limit int64) (text []byte, parsed bool, err error) {
	if r.ContentLength == 0 && len(r.TransferEncoding) == 0 && r.Header.Get("Content-Length") == "" {
		return nil, false, nil
	}
	media, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return nil, false, nil
	}
	// shortcut: body-parser utf-16/utf-32 va gzip/deflate/br tanani ochadi, bu yerda ular 500 oladi; shunday mijoz paydo bo‘lsa qo‘shiladi.
	encoding := strings.ToLower(strings.Join(r.Header.Values("Content-Encoding"), ", "))
	if charset := strings.ToLower(params["charset"]); charset != "" && charset != "utf-8" || encoding != "" && encoding != "identity" {
		return nil, true, errUnsupported
	}
	if r.ContentLength > limit {
		return nil, true, ErrTooLarge
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, true, ErrInvalid
	}
	if int64(len(body)) > limit {
		return nil, true, ErrTooLarge
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	// iconv-lite BOM ni olib tashlaydi. Bo‘sh tana `{}` bo‘ladi, faqat bo‘shliqdan iborat tana esa rad etiladi.
	text = bytes.TrimPrefix(body, []byte("\ufeff"))
	if len(text) > 0 {
		start := bytes.TrimLeft(text, " \t\r\n")
		if len(start) == 0 || start[0] != '{' && start[0] != '[' || !json.Valid(text) {
			return nil, true, ErrInvalid
		}
	}
	return text, true, nil
}

// DecodeBody JSON tanani dst ga o‘qiydi. JSON bo‘lmagan tana ErrInvalid beradi: Nest’da u sxemadan o‘tmaydi.
// shortcut: encoding/json kalitlarni katta-kichik harfga qaramay moslaydi, zod esa aniq nom talab qiladi; sxema tekshiruvi handler’da.
func DecodeBody(r *http.Request, limit int64, dst any) error {
	text, parsed, err := readJSON(r, limit)
	switch {
	case errors.Is(err, ErrTooLarge):
		return ErrTooLarge
	case err != nil || !parsed:
		return ErrInvalid
	case len(text) > 0 && json.Unmarshal(text, dst) != nil:
		return ErrInvalid
	}
	return nil
}

// Mux tana xatosini Nest ErrorFilter kabi yozadi: 413, 400 yoki body-parser’ning 415 xatosi uchun 500.
func failBody(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, ErrTooLarge):
		FailStatus(w, r, http.StatusRequestEntityTooLarge, "validation_failed", "Request body is too large", "")
	case errors.Is(err, ErrInvalid):
		Fail(w, r, "validation_failed", "", "")
	default:
		Fail(w, r, "internal", "", "")
	}
}

// Within kalitlar to‘plami keys ning qismi ekanini tekshiradi: ixtiyoriy kalitli `z.strictObject` uchun (ortiqcha kalit rad etiladi).
func (b Body) Within(keys ...string) bool {
	if b == nil {
		return false
	}
	for k := range b {
		if !slices.Contains(keys, k) {
			return false
		}
	}
	return true
}

// ReadOptionalBody Nest `body ?? {}`: JSON tana kelmagan (yoki bo‘sh) so‘rov bo‘sh obyekt hisoblanadi.
// Tana o‘qib bo‘lingan JSON obyekt bo‘lmasa (massiv, `null`) false.
func ReadOptionalBody(c *Ctx) (Body, bool) {
	text, parsed, err := readJSON(c.R, BodyLimit)
	if err != nil {
		return nil, false
	}
	if !parsed || len(text) == 0 {
		return Body{}, true
	}
	var b Body
	return b, json.Unmarshal(text, &b) == nil && b != nil
}

// CheckBody Mux’dagi tana tekshiruvini (400/413) mustaqil yo‘llar uchun beradi: Nest body-parser’i Express static’dan oldin turadi,
// shuning uchun panelga kelgan GET ham buzilgan JSON tana bilan 400 oladi. Xato javobi yozilgan bo‘lsa false.
func CheckBody(w http.ResponseWriter, r *http.Request) bool {
	if _, _, err := readJSON(r, BodyLimit); err != nil {
		failBody(w, r, err)
		return false
	}
	return true
}
