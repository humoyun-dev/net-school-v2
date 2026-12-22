package httpx

import (
	"encoding/json"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// Body zod `strictObject` ning Go ko‘rinishi: hamma kalit majburiy, ortiqcha kalit rad etiladi.
// Tafsilot mijozga chiqmaydi (validation_failed).
type Body map[string]json.RawMessage

// ReadBody tanani o‘qib, kalitlar to‘plami aynan keys bilan bir xilligini tekshiradi. Tana yo‘q yoki obyekt emas bo‘lsa false.
func ReadBody(c *Ctx, keys ...string) (Body, bool) {
	var b Body
	if DecodeBody(c.R, BodyLimit, &b) != nil {
		return nil, false
	}
	return b, b.Exactly(keys)
}

// Exactly kalitlar to‘plami aynan keys bilan bir xilmi (ichki obyektlar uchun).
func (b Body) Exactly(keys []string) bool {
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

// Str JSON satri (`z.string()`): boshqa tur (null, son) rad etiladi.
func (b Body) Str(key string) (string, bool) {
	var s string
	raw := b[key]
	return s, len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &s) == nil
}

// Text `z.string().min(min).max(max)`: zod 4 uzunlikni Unicode kod nuqtalarida sanaydi (surrogat juftligi bitta).
func (b Body) Text(key string, min, max int) (string, bool) {
	s, ok := b.Str(key)
	n := utf8.RuneCountInString(s)
	return s, ok && n >= min && n <= max
}

// Bool `z.boolean()`.
func (b Body) Bool(key string) (value, ok bool) {
	raw := b[key]
	if string(raw) == "true" || string(raw) == "false" {
		return string(raw) == "true", true
	}
	return false, false
}

// Int `z.int()`: JSON soni (satr, null emas), butun va JS xavfsiz oralig‘ida (|n| ≤ 2^53−1). `5.0` va `5e0` ham 5.
func Int(raw json.RawMessage) (int64, bool) {
	var f float64
	if len(raw) == 0 || raw[0] != '-' && (raw[0] < '0' || raw[0] > '9') || json.Unmarshal(raw, &f) != nil ||
		f != math.Trunc(f) || math.Abs(f) > 1<<53-1 {
		return 0, false
	}
	return int64(f), true
}

// JSTrim `String.prototype.trim`: ECMAScript WhiteSpace va LineTerminator (U+FEFF kiradi, Go’ning U+0085 si kirmaydi).
func JSTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
			return true
		}
		return r >= 0x2000 && r <= 0x200A
	})
}

// StrictUUID zod 4 `z.uuid()`: 1–8 versiya, 8/9/a/b variant, nil va max UUID. Katta-kichik harf farqsiz.
func StrictUUID(s string) bool {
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

// IsUUID db-errors.ts dagi isUuid: versiya va variant tekshirilmaydi (StrictUUID dan yumshoq), katta-kichik harf farqsiz.
func IsUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := range len(s) {
		c := s[i]
		switch {
		case i == 8 || i == 13 || i == 18 || i == 23:
			if c != '-' {
				return false
			}
		case !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'):
			return false
		}
	}
	return true
}

var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// IsSHA256Hex contracts `z.string().regex(/^[0-9a-f]{64}$/)`: kichik harfli 64 belgi.
func IsSHA256Hex(s string) bool { return sha256Hex.MatchString(s) }

var datetimeRE = regexp.MustCompile(`^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$`)

// ParseDateTime zod `iso.datetime({ offset: true })` va JS `new Date(...)` (millisekundgacha kesiladi).
func ParseDateTime(s string) (time.Time, bool) {
	if !datetimeRE.MatchString(s) {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, s)
	return t.UTC().Truncate(time.Millisecond), err == nil
}
