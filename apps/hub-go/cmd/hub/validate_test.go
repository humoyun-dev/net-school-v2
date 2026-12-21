package main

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
		if got := jsTrim(in); got != want {
			t.Errorf("%q: %q, kutilgan %q", in, got, want)
		}
	}
}

// zod 4 `.max()` kod nuqtalarini sanaydi: 256 ta astral belgi (512 UTF-16 birligi) o‘tadi, 257-si o‘tmaydi.
func TestTextCountsCodePoints(t *testing.T) {
	for n, want := range map[int]bool{256: true, 257: false} {
		b := body{"k": json.RawMessage(`"` + strings.Repeat("\U0001F600", n) + `"`)}
		if _, ok := b.text("k", 1, 256); ok != want {
			t.Errorf("%d belgi: %v", n, ok)
		}
	}
	b := body{"k": json.RawMessage(`"\ud800"`), "n": json.RawMessage(`1`)}
	if s, ok := b.text("k", 1, 1); !ok || s != "\ufffd" {
		t.Errorf("yolg‘iz surrogat bitta belgi: %q %v", s, ok)
	}
	if _, ok := b.text("n", 0, 9); ok {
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
		"11111111-1111-1111-1111-111111111111": true, // versiya 1, variant 1 emas
	} {
		if got := strictUUID(in); got != want && in != "11111111-1111-1111-1111-111111111111" {
			t.Errorf("%s: %v, kutilgan %v", in, got, want)
		}
	}
	if strictUUID("11111111-1111-1111-1111-111111111111") {
		t.Error("variant 1 yaroqsiz")
	}
}

func TestValidUsername(t *testing.T) {
	for in, want := range map[string]bool{
		"abc": true, "A.b_c-d": true, "ab": false, ".abc": false, "-abc": false, "a b": false,
		strings.Repeat("a", 64): true, strings.Repeat("a", 65): false,
		"abc\n": false, "\u017fab": false, "\u212aab": false, "ab\U0001f600": false,
	} {
		if got := validUsername(in); got != want {
			t.Errorf("%q: %v, kutilgan %v", in, got, want)
		}
	}
}
