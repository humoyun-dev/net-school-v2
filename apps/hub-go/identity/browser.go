package identity

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"regexp"
	"strings"
)

const (
	browserCookieName  = "__Host-ns_browser"
	maxBrowserAccounts = 5
)

var markShape = regexp.MustCompile(`^[\w-]{22}\.[\w-]{43}$`)

// signMark shu hisobga avval kirgan brauzer belgisi (browser-cookie.ts bilan bir xil). Kalit parol xeshi: tuzi har hisobda
// alohida, shuning uchun belgi boshqa hisobga yaramaydi, parol almashsa yoki tiklansa o‘zi kuchini yo‘qotadi, alohida sir va
// jadval kerak emas. Belgi kirish huquqi bermaydi: parol baribir tekshiriladi.
func signMark(nonce, passwordHash string) string {
	mac := hmac.New(sha256.New, []byte(passwordHash))
	mac.Write([]byte(nonce))
	return nonce + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// marksOf bitta brauzerdan bir necha hisobga kirilishi mumkin: cookie’da oxirgi maxBrowserAccounts ta belgi. Shakli buzuq qism tashlanadi.
func marksOf(cookie string) []string {
	var marks []string
	for i, m := range strings.SplitN(cookie, "~", maxBrowserAccounts+1) {
		if i < maxBrowserAccounts && markShape.MatchString(m) {
			marks = append(marks, m)
		}
	}
	return marks
}

func isSigned(mark, passwordHash string) bool {
	return hmac.Equal([]byte(mark), []byte(signMark(mark[:22], passwordHash)))
}

// knownMark shu hisobning belgisi yoki "". Xizmat hisobining xeshi ochiq o‘zgarmas ('!'): undan belgini har kim yasay oladi,
// shuning uchun rad.
func knownMark(cookie, passwordHash string) string {
	if strings.HasPrefix(passwordHash, hashPrefix) {
		for _, m := range marksOf(cookie) {
			if isSigned(m, passwordHash) {
				return m
			}
		}
	}
	return ""
}

// browserCookie shu hisobning eski belgisi yangisiga almashadi; parol almashganda yangi belgi nextHash bilan imzolanadi.
func browserCookie(cookie, passwordHash, nextHash string) string {
	nonce := make([]byte, 16)
	rand.Read(nonce)
	marks := []string{signMark(base64.RawURLEncoding.EncodeToString(nonce), nextHash)}
	for _, m := range marksOf(cookie) {
		if len(marks) < maxBrowserAccounts && !isSigned(m, passwordHash) {
			marks = append(marks, m)
		}
	}
	return browserCookieName + "=" + strings.Join(marks, "~") + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000"
}
