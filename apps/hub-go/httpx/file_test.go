package httpx

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Node `encodeURIComponent` bilan bir xil (Nest Content-Disposition shundan yasaladi).
func TestEncodeURIComponent(t *testing.T) {
	for in, want := range map[string]string{
		"Vazifa (1)'!*+&o‘ q.docx": "Vazifa%20(1)'!*%2B%26o%E2%80%98%20q.docx",
		"a-b_c.d~e":                "a-b_c.d~e",
		"../x/y?z#w":               "..%2Fx%2Fy%3Fz%23w",
		"é😀":                       "%C3%A9%F0%9F%98%80",
		"%41":                      "%2541",
	} {
		if got := EncodeURIComponent(in); got != want {
			t.Errorf("%q: %q, kutilgan %q", in, got, want)
		}
	}
	if got := Attachment("a b"); got != "attachment; filename*=UTF-8''a%20b" {
		t.Errorf("Attachment: %q", got)
	}
}

// Nest StreamableFile: Range e’tiborsiz (to‘liq 200), ETag va Accept-Ranges yo‘q, HEAD’da tanasiz.
func TestSendStreamIgnoresRangeAndHeadHasNoBody(t *testing.T) {
	meta := FileMeta{ContentType: "application/octet-stream", Disposition: Attachment("f"), Length: 5}
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Range", "bytes=0-1")
	w := httptest.NewRecorder()
	SendStream(w, r, strings.NewReader("hello"), meta)
	if w.Code != 200 || w.Body.String() != "hello" || w.Header().Get("Content-Length") != "5" || w.Header().Get("ETag") != "" || w.Header().Get("Accept-Ranges") != "" {
		t.Fatalf("GET: %d %q %v", w.Code, w.Body, w.Header())
	}
	w = httptest.NewRecorder()
	SendStream(w, httptest.NewRequest(http.MethodHead, "/", nil), strings.NewReader("hello"), meta)
	if w.Code != 200 || w.Body.Len() != 0 || w.Header().Get("Content-Length") != "5" {
		t.Fatalf("HEAD: %d %q", w.Code, w.Body)
	}
}

// Fayl diskda yo‘q: Nest 400 `Bad Request`, Content-Disposition qoladi, ETag Express’niki (probe natijasi).
func TestSendFileMissing(t *testing.T) {
	w := httptest.NewRecorder()
	SendFileMissing(w, httptest.NewRequest(http.MethodGet, "/", nil), FileMeta{ContentType: "application/octet-stream", Disposition: Attachment("f")})
	h := w.Header()
	if w.Code != 400 || w.Body.String() != "Bad Request" || h.Get("Content-Type") != "application/octet-stream; charset=utf-8" ||
		h.Get("ETag") != `W/"b-EFiDB1U+dmqzx9Mo2UjcZ1SJPO8"` || h.Get("Content-Length") != "11" || h.Get("Content-Disposition") == "" {
		t.Fatalf("%d %q %v", w.Code, w.Body, h)
	}
}

func TestBinaryRequiresTheExactContentType(t *testing.T) {
	for value, want := range map[string]bool{"application/octet-stream": true, "application/octet-stream; charset=x": false, "Application/Octet-Stream": false, "": false, "application/json": false} {
		r := httptest.NewRequest(http.MethodPut, "/", nil)
		if value != "" {
			r.Header.Set("Content-Type", value)
		}
		if Binary(r) != want {
			t.Errorf("%q: %v", value, !want)
		}
	}
}

// Pleyer uchun: SendStream’dan farqli ravishda bayt oralig‘i, kuchli ETag va davom ettirish (If-Range).
func TestSendSeekable(t *testing.T) {
	for name, c := range map[string]struct {
		method string
		header map[string]string
		status int
		body   string
	}{
		"to‘liq":             {"GET", nil, 200, "hello"},
		"oraliq":             {"GET", map[string]string{"Range": "bytes=1-2"}, 206, "el"},
		"oxiridan":           {"GET", map[string]string{"Range": "bytes=-2", "If-Range": `"k"`}, 206, "lo"},
		"boshqa fayl":        {"GET", map[string]string{"Range": "bytes=1-2", "If-Range": `"eski"`}, 200, "hello"},
		"chegaradan chiqqan": {"GET", map[string]string{"Range": "bytes=9-"}, 416, "invalid range: failed to overlap\n"},
		"HEAD":               {"HEAD", nil, 200, ""},
	} {
		r := httptest.NewRequest(c.method, "/", nil)
		for key, value := range c.header {
			r.Header.Set(key, value)
		}
		w := httptest.NewRecorder()
		SendSeekable(w, r, strings.NewReader("hello"), "video/webm", Inline("f"), "k")
		h := w.Header()
		if w.Code != c.status || w.Body.String() != c.body {
			t.Errorf("%s: %d %q", name, w.Code, w.Body)
		}
		if c.status != 416 && (h.Get("Content-Type") != "video/webm" || h.Get("Content-Disposition") != Inline("f") || h.Get("ETag") != `"k"` || h.Get("Accept-Ranges") != "bytes") {
			t.Errorf("%s: %v", name, h)
		}
	}
}
