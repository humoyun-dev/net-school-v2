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

// SendJSON Express `res.json` kabi javob beradi: kuchsiz ETag, GET/HEAD uchun 304, HEAD’da tanasiz.
// shortcut: Go U+2028/U+2029 ni doim escape qiladi, JSON.stringify esa yo‘q; bunday matn chiqsa baytlar farq qiladi.
func SendJSON(w http.ResponseWriter, r *http.Request, status int, v any) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(v); err != nil {
		log.Printf("[%s] JSON javob yig‘ilmadi: %v", w.Header().Get(CorrelationHeader), err)
		FailStatus(w, r, http.StatusInternalServerError, "internal", "", "")
		return
	}
	body := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	sum := sha1.Sum(body)
	tag := fmt.Sprintf(`W/"%x-%s"`, len(body), base64.RawStdEncoding.EncodeToString(sum[:]))
	h := w.Header()
	h.Set("ETag", tag)
	if fresh(r, status, tag) {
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

// Express `req.fresh` (fresh@2.0.0). If-None-Match If-Modified-Since dan ustun. Last-Modified yuborilmaydi,
// shuning uchun faqat If-Modified-Since kelsa javob yangi emas. Teglar faqat vergul bilan ajraladi, chetidagi bo‘shliq olinadi.
func fresh(r *http.Request, status int, tag string) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead || status < 200 || status >= 300 {
		return false
	}
	match := strings.Join(r.Header.Values("If-None-Match"), ", ")
	if match == "" || hasToken(r.Header, "Cache-Control", "no-cache") {
		return false
	}
	if match == "*" {
		return true
	}
	for token := range strings.SplitSeq(match, ",") {
		if token = strings.Trim(token, " "); token == tag || "W/"+token == tag {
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
