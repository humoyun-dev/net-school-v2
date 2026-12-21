package httpx

import (
	"net/http/httptest"
	"testing"
)

// request-context.ts `clientIpOf` vektorlari: X-Forwarded-For faqat ishonchli soketdan, eng o‘ng yozuvi.
func TestPeerIPTrustsOnlyConfiguredProxies(t *testing.T) {
	trusted, err := ParseTrustedProxies(" 10.0.0.1 , ::FFFF:10.0.0.2,fe80::1")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		remote    string
		forwarded []string
		want      string
	}{
		{"192.0.2.9:5000", []string{"198.51.100.1"}, "192.0.2.9"},                // ishonchsiz soket: sarlavha e’tiborsiz
		{"10.0.0.1:5000", nil, "10.0.0.1"},                                       // sarlavhasiz
		{"10.0.0.1:5000", []string{"203.0.113.5, 198.51.100.1"}, "198.51.100.1"}, // eng o‘ng yozuv
		{"10.0.0.1:5000", []string{"203.0.113.5", "198.51.100.2 "}, "198.51.100.2"},
		{"10.0.0.1:5000", []string{"198.51.100.1, nope"}, "10.0.0.1"}, // oxirgisi IP emas: soket
		{"[::ffff:10.0.0.2]:5000", []string{"::FFFF:198.51.100.3"}, "198.51.100.3"},
		{"10.0.0.2:5000", []string{"2001:DB8::1"}, "2001:db8::1"},
		{"[fe80::1]:5000", []string{"198.51.100.4"}, "198.51.100.4"},
	} {
		r := httptest.NewRequest("POST", "/", nil)
		r.RemoteAddr = tc.remote
		for _, v := range tc.forwarded {
			r.Header.Add("X-Forwarded-For", v)
		}
		if got := PeerIP(r, trusted); got != tc.want {
			t.Errorf("%s %v: %q, kutilgan %q", tc.remote, tc.forwarded, got, tc.want)
		}
	}
	if got := PeerIP(httptest.NewRequest("POST", "/", nil), nil); got != "192.0.2.1" {
		t.Errorf("ishonchli ro‘yxatsiz: %q", got)
	}
	for _, raw := range []string{"", "  "} {
		if list, err := ParseTrustedProxies(raw); err != nil || len(list) != 0 {
			t.Errorf("%q: %v %v", raw, list, err)
		}
	}
	for _, raw := range []string{"10.0.0.1,", "localhost", "10.0.0.1,,10.0.0.2", "10.0.0.0/8"} {
		if _, err := ParseTrustedProxies(raw); err == nil {
			t.Errorf("%q qabul qilinmasligi kerak", raw)
		}
	}
}
