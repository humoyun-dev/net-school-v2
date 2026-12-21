package httpx

import (
	"errors"
	"io"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func TestDecodeBody(t *testing.T) {
	type input struct {
		Name string `json:"name"`
	}
	for _, tc := range []struct {
		body, media string
		chunked     bool
		want        error
		name        string
	}{
		{`{"name":"a"}`, "application/json", false, nil, "a"},
		{"\ufeff \n{\"name\":\"b\"}", "application/json; charset=UTF-8", false, nil, "b"},
		{"", "application/json", false, nil, ""},
		{`{"name":"a"}`, "text/plain", false, ErrInvalid, ""},
		{"{", "application/json", false, ErrInvalid, ""},
		{`"text"`, "application/json", false, ErrInvalid, ""},
		{" \n", "application/json", false, ErrInvalid, ""},
		{`{"name":1}`, "application/json", false, ErrInvalid, ""},
		{`{"name":"` + strings.Repeat("x", BodyLimit) + `"}`, "application/json", false, ErrTooLarge, ""},
		{`{"name":"` + strings.Repeat("x", BodyLimit) + `"}`, "application/json", true, ErrTooLarge, ""},
	} {
		r := httptest.NewRequest("POST", "/", strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.media)
		if tc.chunked {
			r.ContentLength = -1
		} else {
			r.Header.Set("Content-Length", strconv.Itoa(len(tc.body)))
		}
		var got input
		if err := DecodeBody(r, BodyLimit, &got); !errors.Is(err, tc.want) || got.Name != tc.name {
			t.Fatalf("%.20q: %v, %+v", tc.body, err, got)
		}
		// Qurilma imzosi uchun o‘qilgan baytlar qayta o‘qiladi.
		if again, _ := io.ReadAll(r.Body); tc.want == nil && string(again) != tc.body {
			t.Fatalf("%.20q: tana qayta o‘qilmadi: %q", tc.body, again)
		}
	}
	// Tanasiz so‘rovda Nest req.body undefined bo‘ladi, `Content-Length: 0` da esa `{}`.
	r := httptest.NewRequest("POST", "/", nil)
	r.Header.Set("Content-Type", "application/json")
	if err := DecodeBody(r, BodyLimit, &struct{}{}); err != ErrInvalid {
		t.Fatalf("tanasiz so‘rov: %v", err)
	}
}

// Nest `body ?? {}`: tana kelmasa yoki JSON bo‘lmasa bo‘sh obyekt; massiv va yaroqsiz JSON rad etiladi.
func TestReadOptionalBody(t *testing.T) {
	for _, tc := range []struct {
		body, media string
		keys        int // -1: rad etilgan
	}{
		{`{"restart":true}`, "application/json", 1},
		{"", "application/json", 0},
		{`{"restart":true}`, "text/plain", 0},
		{`{}`, "application/json", 0},
		{`[]`, "application/json", -1},
		{`{`, "application/json", -1},
	} {
		r := httptest.NewRequest("POST", "/", strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.media)
		r.Header.Set("Content-Length", strconv.Itoa(len(tc.body)))
		b, ok := ReadOptionalBody(&Ctx{R: r})
		if ok != (tc.keys >= 0) || ok && len(b) != tc.keys {
			t.Errorf("%q %s: ok=%v %v", tc.body, tc.media, ok, b)
		}
	}
	if b := (Body{"a": nil}); !b.Within("a", "b") || b.Within("b") || Body(nil).Within("a") {
		t.Error("Within")
	}
}

// Nest `raw({ type: 'image/jpeg', limit })`: parser guard’dan oldin ishlaydi, shuning uchun limitdan katta tana imzosiz ham 413;
// boshqa Content-Type va tanasiz so‘rov oddiy qurilma yo‘liga tushadi (imzo yo‘q: 401).
func TestAuthenticateDeviceRaw(t *testing.T) {
	const limit = 8
	for _, tc := range []struct {
		name, media, encoding string
		size                  int
		chunked               bool
		status                int
	}{
		{"limitdan katta", "image/jpeg", "", limit + 1, false, 413},
		{"limitdan katta, chunked", "image/jpeg", "", limit + 1, true, 413},
		{"aynan limit, imzosiz", "image/jpeg", "", limit, false, 401},
		{"katta harf va parametr", "Image/JPEG; q=1", "", limit + 1, false, 413},
		{"boshqa tur o‘qilmaydi", "application/octet-stream", "", limit + 1, false, 401},
		{"siqilgan tana", "image/jpeg", "gzip", limit, false, 500},
		{"tanasiz", "image/jpeg", "", 0, false, 401},
	} {
		r := httptest.NewRequest("POST", "/", strings.NewReader(strings.Repeat("x", tc.size)))
		r.Header.Set("Content-Type", tc.media)
		if tc.encoding != "" {
			r.Header.Set("Content-Encoding", tc.encoding)
		}
		if tc.chunked {
			r.ContentLength = -1
		}
		w := httptest.NewRecorder()
		c := &Ctx{W: w, R: r}
		if _, body, ok := c.AuthenticateDeviceRaw("image/jpeg", limit); ok || body != nil || w.Code != tc.status {
			t.Errorf("%s: HTTP %d %s", tc.name, w.Code, w.Body)
		}
	}
}
