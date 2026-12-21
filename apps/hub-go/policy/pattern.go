// Package policy dars siyosati yo‘llari (apps/api/src/modules/policy) va URL pattern qoidalari.
package policy

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"golang.org/x/net/idna"
)

// maxPatternLength packages/domain/src/policy/url-pattern.ts dagi MAX_PATTERN_LENGTH (UTF-16 birliklarida).
const maxPatternLength = 300

var (
	// JS regex’lari ASCII; Go’ning (?i) Kelvin belgisi va ſ ni ham moslashtiradi, shuning uchun matn avval asciiLower’dan o‘tadi.
	otherScheme = regexp.MustCompile(`^[a-z][a-z0-9+.-]*:`)
	knownScheme = regexp.MustCompile(`^(javascript|data|file|about|blob|vbscript|ftp|ws|wss|mailto|chrome|edge|view-source)(:|$)`)
	portSuffix  = regexp.MustCompile(`:([0-9]{1,5})$`)
	asciiHostRe = regexp.MustCompile(`^[a-z0-9-]+(\.[a-z0-9-]+)*$`)
	pathRe      = regexp.MustCompile(`^/[A-Za-z0-9\-._~/]*$`)
)

// whatwg `new URL("http://" + host).hostname` dagi domain-to-ASCII: UTS46, non-transitional, CheckHyphens/VerifyDnsLength o‘chiq.
// shortcut: idna jadvallari Node (ada) dagi Unicode versiyasidan farq qilishi mumkin; lesson-vectors.json shu farqni kuzatadi.
// ada yaroqsiz punycode yorlig‘ini (`xn--`) qabul qiladi, Go rad etadi (pattern_test.go punycodeDivergence).
var whatwg = idna.New(idna.MapForLookup(), idna.BidiRule(), idna.CheckHyphens(false), idna.CheckJoiners(true),
	idna.StrictDomainName(false), idna.Transitional(false), idna.VerifyDNSLength(false))

func asciiLower(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, s)
}

func utf16Len(s string) int { return len(utf16.Encode([]rune(s))) }

// NormalizePattern url-pattern.ts `normalizePattern`: noto‘g‘ri bo‘lsa ok=false.
func NormalizePattern(input string) (string, bool) {
	rest := httpx.JSTrim(input)
	if rest == "" || utf16Len(rest) > maxPatternLength {
		return "", false
	}
	if low := asciiLower(rest); strings.HasPrefix(low, "http://") {
		rest = rest[len("http://"):]
	} else if strings.HasPrefix(low, "https://") {
		rest = rest[len("https://"):]
	}
	low := asciiLower(rest)
	if loc := otherScheme.FindStringIndex(low); loc != nil && (loc[1] == len(low) || low[loc[1]] < '0' || low[loc[1]] > '9') {
		return "", false
	}
	if knownScheme.MatchString(low) {
		return "", false
	}
	hostPart, path := rest, ""
	if slash := strings.IndexByte(rest, '/'); slash >= 0 {
		hostPart, path = rest[:slash], rest[slash:]
	}
	if m := portSuffix.FindStringSubmatchIndex(hostPart); m != nil {
		if port, _ := strconv.Atoi(hostPart[m[2]:m[3]]); port > 65535 {
			return "", false
		}
		hostPart = hostPart[:m[0]]
	}
	wildcard := strings.HasPrefix(hostPart, "*.")
	if wildcard {
		hostPart = hostPart[2:]
	}
	host, ok := asciiHost(hostPart)
	if !ok || path != "" && !pathRe.MatchString(path) {
		return "", false
	}
	for seg := range strings.SplitSeq(path, "/") {
		if seg == "." || seg == ".." {
			return "", false
		}
	}
	if path = canonicalPath(path); path == "/" {
		path = ""
	}
	out := host + path
	if wildcard {
		out = "*." + out
	}
	if utf16Len(out) > maxPatternLength {
		return "", false
	}
	return out, true
}

// canonicalPath `canonicalPath` (kengaytirilgan shakl). Pattern yo‘lida faqat [A-Za-z0-9-._~/] qoladi, shuning uchun
// %-ochish va `;param` kesish kerak emas.
func canonicalPath(path string) string {
	var out []string
	for raw := range strings.SplitSeq(strings.ToLower(path), "/") {
		if raw != "" && raw != "." {
			out = append(out, raw)
		}
	}
	trailing := ""
	if strings.HasSuffix(path, "/") && len(out) > 0 {
		trailing = "/"
	}
	return "/" + strings.Join(out, "/") + trailing
}

func asciiHost(raw string) (string, bool) {
	if raw == "" {
		return "", false
	}
	for _, r := range raw {
		if !unicode.IsLetter(r) && !unicode.IsNumber(r) && r != '.' && r != '-' {
			return "", false
		}
	}
	host, err := whatwg.ToASCII(raw)
	if err != nil || host == "" {
		return "", false
	}
	if endsInNumber(host) {
		if host, ok := parseIPv4(host); ok {
			return host, true
		}
		return "", false
	}
	host = strings.TrimSuffix(host, ".")
	return host, asciiHostRe.MatchString(host)
}

func endsInNumber(host string) bool {
	parts := strings.Split(host, ".")
	if parts[len(parts)-1] == "" {
		if len(parts) == 1 {
			return false
		}
		parts = parts[:len(parts)-1]
	}
	last := parts[len(parts)-1]
	if last != "" && strings.Trim(last, "0123456789") == "" {
		return true
	}
	_, ok := ipv4Number(last)
	return ok
}

// ipv4Number WHATWG "IPv4 number parser": 0x — o‘n oltilik, bosh 0 — sakkizlik. Juda katta qiymat MaxUint32+ bo‘lib qaytadi.
func ipv4Number(s string) (uint64, bool) {
	if s == "" {
		return 0, false
	}
	base := 10
	switch {
	case len(s) >= 2 && (s[:2] == "0x" || s[:2] == "0X"):
		s, base = s[2:], 16
	case len(s) >= 2 && s[0] == '0':
		s, base = s[1:], 8
	}
	if s == "" {
		return 0, true
	}
	n, err := strconv.ParseUint(s, base, 64)
	if err != nil {
		if ne, ok := err.(*strconv.NumError); ok && ne.Err == strconv.ErrRange {
			return math.MaxUint64, true
		}
		return 0, false
	}
	return n, true
}

func parseIPv4(host string) (string, bool) {
	parts := strings.Split(host, ".")
	if parts[len(parts)-1] == "" && len(parts) > 1 {
		parts = parts[:len(parts)-1]
	}
	if len(parts) > 4 {
		return "", false
	}
	nums := make([]uint64, len(parts))
	for i, p := range parts {
		n, ok := ipv4Number(p)
		if !ok {
			return "", false
		}
		if i < len(parts)-1 && n > 255 {
			return "", false
		}
		nums[i] = n
	}
	last := nums[len(nums)-1]
	if last >= uint64(1)<<(8*(5-len(nums))) {
		return "", false
	}
	for i, n := range nums[:len(nums)-1] {
		last += n << (8 * (3 - i))
	}
	return strconv.Itoa(int(last>>24&255)) + "." + strconv.Itoa(int(last>>16&255)) + "." +
		strconv.Itoa(int(last>>8&255)) + "." + strconv.Itoa(int(last&255)), true
}
