package canonjson

import (
	"encoding/json"
	"os"
	"testing"
)

func TestCanonical(t *testing.T) {
	raw, err := os.ReadFile("../../../../tests/migration/authorize-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Canonical []struct{ Input, Canonical string }
	}
	if err := json.Unmarshal(raw, &v); err != nil || len(v.Canonical) == 0 {
		t.Fatal(err)
	}
	for _, tc := range v.Canonical {
		var request any
		if err := json.Unmarshal([]byte(tc.Input), &request); err != nil {
			t.Fatal(err)
		}
		if got, err := Canonical(request); err != nil || got != tc.Canonical {
			t.Errorf("%s:\n go %q %v\n ts %q", tc.Input, got, err, tc.Canonical)
		}
	}
}

// Go turlari (struct, time, tipli massiv) ham JSON orqali shu matnga keladi.
func TestCanonicalGoValues(t *testing.T) {
	type request struct {
		B   int      `json:"b"`
		A   []string `json:"a"`
		Opt *string  `json:"opt,omitempty"`
		F   float64  `json:"f"`
	}
	got, err := Canonical(request{B: 1, A: []string{"y", "<x>"}, F: 2})
	if err != nil || got != `{"a":["y","<x>"],"b":1,"f":2}` {
		t.Fatalf("%s %v", got, err)
	}
}
