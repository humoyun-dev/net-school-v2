package httpx

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestJSTrim(t *testing.T) {
	// JS trim: U+FEFF kesiladi, U+0085 (NEL) kesilmaydi; Go’ning TrimSpace’i aksincha.
	for in, want := range map[string]string{
		"  a b \t\n":                "a b",
		"\ufeffa\u00a0":             "a",
		"\u2028a\u2029\u3000\u2003": "a",
		"\u0085a\u0085":             "\u0085a\u0085",
		"\u200ba\u200b":             "\u200ba\u200b",
		"   ":                       "",
	} {
		if got := JSTrim(in); got != want {
			t.Errorf("%q: %q, kutilgan %q", in, got, want)
		}
	}
}

// zod 4 `.max()` kod nuqtalarini sanaydi: 256 ta astral belgi (512 UTF-16 birligi) o‘tadi, 257-si o‘tmaydi.
func TestTextCountsCodePoints(t *testing.T) {
	for n, want := range map[int]bool{256: true, 257: false} {
		b := Body{"k": json.RawMessage(`"` + strings.Repeat("\U0001F600", n) + `"`)}
		if _, ok := b.Text("k", 1, 256); ok != want {
			t.Errorf("%d belgi: %v", n, ok)
		}
	}
	b := Body{"k": json.RawMessage(`"\ud800"`), "n": json.RawMessage(`1`)}
	if s, ok := b.Text("k", 1, 1); !ok || s != "\ufffd" {
		t.Errorf("yolg‘iz surrogat bitta belgi: %q %v", s, ok)
	}
	if _, ok := b.Text("n", 0, 9); ok {
		t.Error("son satr emas")
	}
}

func TestStrictUUID(t *testing.T) {
	for in, want := range map[string]bool{
		"0b3c2f5e-7d1a-4c6b-8e2f-1a2b3c4d5e6f": true,
		"0B3C2F5E-7D1A-4C6B-AE2F-1A2B3C4D5E6F": true,
		"00000000-0000-0000-0000-000000000000": true,
		"ffffffff-ffff-ffff-ffff-ffffffffffff": true,
		"0b3c2f5e-7d1a-9c6b-8e2f-1a2b3c4d5e6f": false, // versiya 9
		"0b3c2f5e-7d1a-0c6b-8e2f-1a2b3c4d5e6f": false, // versiya 0
		"0b3c2f5e-7d1a-4c6b-ce2f-1a2b3c4d5e6f": false, // variant c
		"0b3c2f5e-7d1a-4c6b-8e2f-1a2b3c4d5e6":  false,
		"0b3c2f5e-7d1a-4c6b-8e2f-1a2b3c4d5e6g": false,
		"0b3c2f5e07d1a-4c6b-8e2f-1a2b3c4d5e6f": false,
		"11111111-1111-1111-1111-111111111111": false, // versiya 1, lekin variant 1
	} {
		if got := StrictUUID(in); got != want {
			t.Errorf("%s: %v, kutilgan %v", in, got, want)
		}
	}
}
