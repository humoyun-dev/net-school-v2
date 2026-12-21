package identity

import (
	"strings"
	"testing"
)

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
