package identity

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"strings"

	"golang.org/x/crypto/scrypt"
)

// apps/api/src/modules/identity/password.ts dagi pin qilingan parametrlar: `scrypt$N$r$p$<salt>$<key>`, tuz va kalit base64url (to‘ldirgichsiz).
const (
	scryptN, scryptR, scryptP = 32768, 8, 1
	keyLength                 = 64
	saltLength                = 16
	hashPrefix                = "scrypt$32768$8$1$"
)

// Node scrypt’lari libuv havzasida (4 oqim) yuradi; har biri 32 MiB. Go’da ham shuncha, aks holda parallel loginlar xotirani to‘ldiradi.
var scryptSlots = make(chan struct{}, 4)

var dummySalt = bytes.Repeat([]byte{7}, saltLength)

func derive(plain string, salt []byte) ([]byte, error) {
	scryptSlots <- struct{}{}
	defer func() { <-scryptSlots }()
	return scrypt.Key([]byte(plain), salt, scryptN, scryptR, scryptP, keyLength)
}

func HashPassword(plain string) (string, error) {
	salt := make([]byte, saltLength)
	rand.Read(salt)
	key, err := derive(plain, salt)
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding
	return hashPrefix + enc.EncodeToString(salt) + "$" + enc.EncodeToString(key), nil
}

// VerifyPassword faqat aniq pin qilingan parametrlarni qabul qiladi: begona N bilan CPU/xotira hujumi bo‘lmaydi.
// shortcut: base64url qat’iy (Node Buffer.from yumshoq: to‘ldirgich va standart alifboni ham o‘qiydi); Nest’ning o‘zi shunday xesh yozmaydi.
func VerifyPassword(plain, stored string) bool {
	rest, ok := strings.CutPrefix(stored, hashPrefix)
	if !ok {
		return false
	}
	parts := strings.Split(rest, "$")
	if len(parts) != 2 {
		return false
	}
	salt, err1 := base64.RawURLEncoding.DecodeString(parts[0])
	expected, err2 := base64.RawURLEncoding.DecodeString(parts[1])
	if err1 != nil || err2 != nil || len(salt) != saltLength || len(expected) != keyLength {
		return false
	}
	actual, err := derive(plain, salt)
	return err == nil && subtle.ConstantTimeCompare(actual, expected) == 1
}

// BurnPassword Nest `verifyPassword(password, DUMMY_HASH)`: noma’lum, o‘chirilgan yoki qulflangan hisobda ham bir xil scrypt ishi bajariladi.
func BurnPassword(plain string) { derive(plain, dummySalt) }

// OneTimePassword bir martalik parol (panelda tiklash): birinchi kirishda almashtiriladi, 20 belgi.
func OneTimePassword() string {
	b := make([]byte, 15)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
