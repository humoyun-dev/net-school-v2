package httpx

import (
	"errors"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// ParseQuery Node `querystring.parse` (Express 5 standart so‘rov o‘qigichi): `+` bo‘shliq, noto‘g‘ri `%` belgisi o‘z holicha
// qoladi (Go’ning url.ParseQuery esa bunday juftni tashlab yuboradi), `key[]` kabi kalitlar oddiy matn.
// shortcut: Node’ning 1000 kalit chegarasi takrorlanmaydi.
func ParseQuery(raw string) url.Values {
	out := url.Values{}
	for pair := range strings.SplitSeq(raw, "&") {
		if pair == "" {
			continue
		}
		key, value, _ := strings.Cut(pair, "=")
		key, value = nodeUnescape(key), nodeUnescape(value)
		out[key] = append(out[key], value)
	}
	return out
}

func nodeUnescape(s string) string {
	s = strings.ReplaceAll(s, "+", " ")
	var b []byte
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]) {
			n, _ := strconv.ParseUint(s[i+1:i+3], 16, 8)
			b = append(b, byte(n))
			i += 2
			continue
		}
		b = append(b, s[i])
	}
	return strings.ToValidUTF8(string(b), "\uFFFD")
}

func isHex(c byte) bool { return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' }

var decimalRE = regexp.MustCompile(`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$`)

// JSNumber JS `Number(string)` (`z.coerce.number()` so‘rov satrida): bo‘shliq kesiladi, bo‘sh satr 0, 0x/0o/0b, Infinity.
func JSNumber(s string) (float64, bool) {
	s = JSTrim(s)
	switch {
	case s == "":
		return 0, true
	case s == "Infinity" || s == "+Infinity":
		return math.Inf(1), true
	case s == "-Infinity":
		return math.Inf(-1), true
	case len(s) > 2 && s[0] == '0' && strings.ContainsRune("xXoObB", rune(s[1])):
		base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[s[1]]
		n, err := strconv.ParseUint(s[2:], base, 64)
		if errors.Is(err, strconv.ErrRange) {
			return math.Inf(1), true
		}
		return float64(n), err == nil
	case decimalRE.MatchString(s):
		f, err := strconv.ParseFloat(s, 64)
		return f, err == nil || math.IsInf(f, 0)
	}
	return 0, false
}
