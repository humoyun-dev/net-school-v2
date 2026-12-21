package httpx

import (
	"slices"
	"testing"
)

func TestParseQueryLikeNode(t *testing.T) {
	v := ParseQuery("a=1&&b=%31%32+x&c&c=2&d=%zz&e=%2&f=%E4%BD&%zz=1&g[]=1")
	for key, want := range map[string][]string{"a": {"1"}, "b": {"12 x"}, "c": {"", "2"}, "d": {"%zz"}, "e": {"%2"},
		"f": {"\uFFFD"}, "%zz": {"1"}, "g[]": {"1"}} {
		if !slices.Equal(v[key], want) {
			t.Errorf("%q = %q, kutilgan %q", key, v[key], want)
		}
	}
	if len(ParseQuery("")) != 0 {
		t.Error("bo‘sh so‘rov")
	}
}
