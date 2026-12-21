package httpx

import (
	"net/http"
	"regexp"
	"strings"
	"testing"
)

func TestCorrelationID(t *testing.T) {
	uuid := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	seen := map[string]bool{}
	for _, values := range [][]string{nil, {""}, {"1234567"}, {strings.Repeat("a", 65)}, {"invalid!"}, {"12345678", "abcdefgh"}} {
		header := http.Header{}
		for _, value := range values {
			header.Add(CorrelationHeader, value)
		}
		id := correlationID(header)
		if !uuid.MatchString(id) || seen[id] {
			t.Fatalf("%q uchun yangi UUIDv4 kutilgan, olindi %q", values, id)
		}
		seen[id] = true
	}
	for _, value := range []string{"Az-12345", strings.Repeat("Z", 64)} {
		header := http.Header{}
		header.Set(CorrelationHeader, value)
		if id := correlationID(header); id != value {
			t.Fatalf("%q o‘rniga %q qaytdi", value, id)
		}
	}
}
