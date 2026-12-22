package httpx

import (
	"bytes"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Time JSON’da JS `toISOString()` kabi: UTC va millisekundgacha kesilgan.
type Time time.Time

func (t Time) MarshalJSON() ([]byte, error) {
	return []byte(time.Time(t).UTC().Format(`"2006-01-02T15:04:05.000Z"`)), nil
}

// UnmarshalJSON MarshalJSON formatini qaytarib o‘qiydi (sinovlar va ichki mijozlar uchun).
func (t *Time) UnmarshalJSON(b []byte) error {
	v, err := time.Parse(`"2006-01-02T15:04:05.000Z"`, string(b))
	*t = Time(v)
	return err
}

// SendJSON Express `res.json` kabi javob beradi: kuchsiz ETag, GET/HEAD uchun 304, HEAD’da tanasiz.
func SendJSON(w http.ResponseWriter, r *http.Request, status int, v any) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(v); err != nil {
		log.Printf("[%s] JSON javob yig‘ilmadi: %v", w.Header().Get(CorrelationHeader), err)
		FailStatus(w, r, http.StatusInternalServerError, "internal", "", "")
		return
	}
	body := rawLineSeparators(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
	tag := WeakETag(body)
	h := w.Header()
	h.Set("ETag", tag)
	if Fresh(r, status, tag, "") {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		w.Write(body)
	}
}

// WeakETag Express `res.send` ETag’i: `W/"<uzunlik hex>-<sha1 base64 ning birinchi 27 belgisi>"`.
func WeakETag(body []byte) string {
	sum := sha1.Sum(body)
	return fmt.Sprintf(`W/"%x-%s"`, len(body), base64.RawStdEncoding.EncodeToString(sum[:]))
}

// Fresh Express `req.fresh` (fresh@2.0.0). If-None-Match If-Modified-Since dan ustun. lastModified bo‘sh bo‘lsa
// (JSON va sahifa javoblarida Last-Modified yuborilmaydi) faqat If-Modified-Since kelganda javob yangi emas.
// Teglar faqat vergul bilan ajraladi, chetidagi bo‘shliq olinadi.
func Fresh(r *http.Request, status int, tag, lastModified string) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead || status < 200 || status >= 300 {
		return false
	}
	match := strings.Join(r.Header.Values("If-None-Match"), ", ")
	since := strings.Join(r.Header.Values("If-Modified-Since"), ", ")
	if match == "" && since == "" || hasToken(r.Header, "Cache-Control", "no-cache") {
		return false
	}
	if match != "" {
		return match == "*" || ETagIn(match, tag)
	}
	last, err := http.ParseTime(lastModified)
	asked, err2 := http.ParseTime(since)
	return err == nil && err2 == nil && !last.After(asked)
}

// ETagIn teg ro‘yxatda bormi (fresh@2 va send: zaif taqqoslash, `W/` ikki tomonda ham qabul qilinadi).
func ETagIn(list, tag string) bool {
	for token := range strings.SplitSeq(list, ",") {
		if token = strings.Trim(token, " "); token == tag || "W/"+token == tag || token == "W/"+tag {
			return true
		}
	}
	return false
}

func hasToken(header http.Header, key, token string) bool {
	for _, line := range header.Values(key) {
		for part := range strings.SplitSeq(line, ",") {
			if strings.TrimSpace(part) == token {
				return true
			}
		}
	}
	return false
}

// rawLineSeparators Go kodlovchisi doim escape qiladigan U+2028 va U+2029 ni JSON.stringify kabi xom UTF-8 qiladi.
// Faqat haqiqiy `\u2028` escape almashadi: `"\\u2028"` (backslash va matn) o‘zgarmaydi, chunki `\\` juftligi birga o‘tkazib yuboriladi.
func rawLineSeparators(body []byte) []byte {
	if !bytes.Contains(body, []byte(`\u202`)) {
		return body
	}
	out := make([]byte, 0, len(body))
	for i := 0; i < len(body); i++ {
		if body[i] != '\\' || i+1 == len(body) {
			out = append(out, body[i])
			continue
		}
		switch {
		case bytes.HasPrefix(body[i:], []byte(`\u2028`)):
			out = append(out, "\u2028"...)
			i += 5
		case bytes.HasPrefix(body[i:], []byte(`\u2029`)):
			out = append(out, "\u2029"...)
			i += 5
		default:
			out = append(out, body[i], body[i+1])
			i++
		}
	}
	return out
}
