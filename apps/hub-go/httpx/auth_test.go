package httpx

import (
	"net/http"
	"testing"
)

func TestSessionCookie(t *testing.T) {
	for _, tc := range []struct {
		lines []string
		want  string
	}{
		{nil, ""},
		{[]string{"s=other; __Host-ns_sid = value ; x=1"}, "value"},
		{[]string{"other=value", "__Host-ns_sid=first; __Host-ns_sid=second"}, "first"},
		{[]string{"__Host-ns_sid=; __Host-ns_sid=second"}, ""},
		{[]string{`__Host-ns_sid="quoted%20value"`}, `"quoted%20value"`},
		{[]string{"__host-ns_sid=other"}, ""},
	} {
		h := http.Header{"Cookie": tc.lines}
		if got := sessionToken(h); got != tc.want {
			t.Errorf("cookie: %q, kutilgan %q", got, tc.want)
		}
	}
}
