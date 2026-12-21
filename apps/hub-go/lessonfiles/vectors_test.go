package lessonfiles

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

type vectors struct {
	Names []struct {
		Name  string `json:"name"`
		Valid bool   `json:"valid"`
	} `json:"names"`
	DeclareFiles []struct {
		Input  json.RawMessage `json:"input"`
		Valid  bool            `json:"valid"`
		Output struct {
			LessonID, Name, SHA256 string
			Size                   float64
		} `json:"output"`
	} `json:"declareFiles"`
}

func load(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/migration/policy-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// TS `fileNameSchema` bilan har nom uchun bir xil yaroqlilik.
func TestFileNameVectors(t *testing.T) {
	for _, c := range load(t).Names {
		if got := validName(c.Name); got != c.Valid {
			t.Errorf("%q: TS %v, Go %v", c.Name, c.Valid, got)
		}
	}
}

// TS `declareFileRequestSchema` bilan bir xil yaroqlilik va chiqish.
func TestDeclareVectors(t *testing.T) {
	for i, c := range load(t).DeclareFiles {
		var b httpx.Body
		if len(c.Input) > 0 && c.Input[0] == '{' {
			json.Unmarshal(c.Input, &b)
		}
		in, ok := parseDeclare(b)
		if ok != c.Valid {
			t.Errorf("#%d %s: TS %v, Go %v", i, c.Input, c.Valid, ok)
			continue
		}
		if ok && (in.LessonID != c.Output.LessonID || in.Name != c.Output.Name || in.SHA256 != c.Output.SHA256 || float64(in.Size) != c.Output.Size) {
			t.Errorf("#%d: %+v != %+v", i, in, c.Output)
		}
	}
}
