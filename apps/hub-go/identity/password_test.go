package identity

import (
	"regexp"
	"testing"
)

// Bu xeshlar Node'dagi apps/api/src/modules/identity/password.ts hashPassword() bilan yaratilgan.
const (
	nodeHash        = "scrypt$32768$8$1$DjWCFo8Y6n9wvkrh36XXWQ$7B5AVWSe4lSRWRehEZq1kA2StW8ObbaM9FURIZZnnGEFGwtKxWbgR-J0idl_vCCBxR2gcPLEcBRc1EejkXqPkA"
	nodeHashUnicode = "scrypt$32768$8$1$Erd3ujUlUP2tsobQQ0kFyA$BIF3jnrP6NE8erzcGs2ldLTdEmMTD_Fg4sZMZmU04Is-MKfHlqTtc5Md0gTnZKTfs3rrMX4xtJ2EbnZiKH8QQw"
)

func TestVerifyNodeHash(t *testing.T) {
	for _, tc := range []struct {
		plain, stored string
		want          bool
	}{
		{"Sinov-parol-2026!", nodeHash, true},
		{"Sinov-parol-2026", nodeHash, false},
		{"", nodeHash, false},
		{"Parol-ü-日本-😀-12345", nodeHashUnicode, true},
		{"Parol-ü-日本-😀-12346", nodeHashUnicode, false},
	} {
		if got := VerifyPassword(tc.plain, tc.stored); got != tc.want {
			t.Errorf("%q: %v, kutilgan %v", tc.plain, got, tc.want)
		}
	}
}

func TestVerifyRejectsMalformed(t *testing.T) {
	for _, bad := range []string{"", "x", "scrypt$1$8$1$aa$bb", "scrypt$32768$8$1$$", "bcrypt$whatever", "scrypt$999999999$8$1$aa$bb",
		nodeHash + "$extra", "scrypt$32768$8$1$DjWCFo8Y6n9wvkrh36XXWQ$AAAA"} {
		if VerifyPassword("pw", bad) {
			t.Errorf("%q qabul qilindi", bad)
		}
	}
}

// Go yaratgan xesh Node'ning pin qilingan formatida (password.test.ts bilan bir xil ifoda) va Go'da tasdiqlanadi.
func TestHashFormatRoundTrip(t *testing.T) {
	stored, err := HashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$`).MatchString(stored) {
		t.Fatal(stored)
	}
	other, _ := HashPassword("correct horse battery")
	if other == stored || !VerifyPassword("correct horse battery", stored) || VerifyPassword("correct horse batterY", stored) {
		t.Fatal("xesh tasodifiy tuz bilan yaratilib, to‘g‘ri parolni tasdiqlashi kerak")
	}
	if got := OneTimePassword(); len(got) != 20 {
		t.Fatalf("bir martalik parol %q", got)
	}
}
