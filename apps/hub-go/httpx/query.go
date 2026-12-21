package httpx

import (
	"net/url"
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
