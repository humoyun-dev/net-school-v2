package collate

import (
	"encoding/json"
	"os"
	"testing"
)

// Node `localeCompare` bilan har juftlik uchun bir xil ishora (scripts/migration/collate-vectors.mjs).
func TestCompareMatchesLocaleCompare(t *testing.T) {
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var pairs [][3]any
	if err := json.Unmarshal(raw, &pairs); err != nil {
		t.Fatal(err)
	}
	if len(pairs) < 1000 {
		t.Fatalf("faqat %d juftlik", len(pairs))
	}
	for _, p := range pairs {
		a, b, want := p[0].(string), p[1].(string), int(p[2].(float64))
		if got := Compare(a, b); got != want {
			t.Errorf("Compare(%q, %q) = %d, Node %d", a, b, got, want)
		}
	}
}
