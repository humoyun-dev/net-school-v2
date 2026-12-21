package main

import (
	"encoding/json"
	"strings"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
)

// body zod `strictObject` ning Go ko‘rinishi: hamma kalit majburiy, ortiqcha kalit rad etiladi.
// Tafsilot mijozga chiqmaydi (validation_failed).
type body map[string]json.RawMessage

// readBody tanani o‘qib, kalitlar to‘plami aynan keys bilan bir xilligini tekshiradi. Tana yo‘q yoki obyekt emas bo‘lsa false.
func readBody(c *httpx.Ctx, keys ...string) (body, bool) {
	var b body
	if httpx.DecodeBody(c.R, httpx.BodyLimit, &b) != nil {
		return nil, false
	}
	return b, b.exactly(keys)
}

func (b body) exactly(keys []string) bool {
	if b == nil || len(b) != len(keys) {
		return false
	}
	for _, k := range keys {
		if _, ok := b[k]; !ok {
			return false
		}
	}
	return true
}

// str JSON satri (`z.string()`): boshqa tur (null, son) rad etiladi.
func (b body) str(key string) (string, bool) {
	var s string
	raw := b[key]
	return s, len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &s) == nil
}

// text `z.string().min(min).max(max)`: zod 4 uzunlikni Unicode kod nuqtalarida sanaydi (surrogat juftligi bitta).
func (b body) text(key string, min, max int) (string, bool) {
	s, ok := b.str(key)
	n := utf8.RuneCountInString(s)
	return s, ok && n >= min && n <= max
}

func (b body) boolean(key string) (value, ok bool) {
	raw := b[key]
	if string(raw) == "true" || string(raw) == "false" {
		return string(raw) == "true", true
	}
	return false, false
}

// jsTrim `String.prototype.trim`: ECMAScript WhiteSpace va LineTerminator (U+FEFF kiradi, Go’ning U+0085 si kirmaydi).
func jsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
			return true
		}
		return r >= 0x2000 && r <= 0x200A
	})
}

// strictUUID zod 4 `z.uuid()`: 1–8 versiya, 8/9/a/b variant, nil va max UUID. Katta-kichik harf farqsiz.
func strictUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	switch strings.ToLower(s) {
	case "00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff":
		return true
	}
	for i := range len(s) {
		c := s[i] | 0x20 // ASCII katta harfni kichikka
		switch {
		case i == 8 || i == 13 || i == 18 || i == 23:
			if s[i] != '-' {
				return false
			}
		case i == 14:
			if s[i] < '1' || s[i] > '8' {
				return false
			}
		case i == 19:
			if c != '8' && c != '9' && c != 'a' && c != 'b' {
				return false
			}
		case !(s[i] >= '0' && s[i] <= '9' || c >= 'a' && c <= 'f'):
			return false
		}
	}
	return true
}

// validUsername `usernameSchema`: /^[a-z0-9][a-z0-9._-]{2,63}$/i. Unicode katlanishi (Kelvin, uzun s) o‘tmasligi uchun qo‘lda tekshiriladi.
func validUsername(s string) bool {
	if len(s) < 3 || len(s) > 64 {
		return false
	}
	for i := range len(s) {
		c := s[i] | 0x20
		letterOrDigit := c >= 'a' && c <= 'z' || s[i] >= '0' && s[i] <= '9'
		if !letterOrDigit && (i == 0 || s[i] != '.' && s[i] != '_' && s[i] != '-') {
			return false
		}
	}
	return true
}

// roleInput `roleInputSchema`: {role, siteId} qat’iy obyekt; school_admin’dan boshqa rol sayt talab qiladi.
func roleInput(o body) (identity.RoleInput, bool) {
	var in identity.RoleInput
	var ok bool
	if !o.exactly([]string{"role", "siteId"}) {
		return in, false
	}
	if in.Role, ok = o.str("role"); !ok || !access.IsRole(in.Role) {
		return in, false
	}
	if string(o["siteId"]) != "null" {
		id, ok := o.str("siteId")
		if !ok || !strictUUID(id) {
			return in, false
		}
		in.SiteID = &id
	}
	return in, in.Role == access.RoleSchoolAdmin || in.SiteID != nil
}
