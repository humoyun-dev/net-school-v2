package recordings

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// TS `declareRecordingRequestSchema` bilan bir xil yaroqlilik va chiqish (startedAt millisekundgacha, UTC).
func TestDeclareVectors(t *testing.T) {
	raw, err := os.ReadFile("../../../tests/migration/policy-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Declares []struct {
			Input  json.RawMessage `json:"input"`
			Valid  bool            `json:"valid"`
			Output struct {
				LessonID, SHA256      string
				Seq, DurationMs, Size int64
				StartedAt             string
			} `json:"output"`
		} `json:"declareRecordings"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Declares) < 10 {
		t.Fatal("vektorlar yo‘q")
	}
	for i, c := range v.Declares {
		var b httpx.Body
		if len(c.Input) > 0 && c.Input[0] == '{' {
			json.Unmarshal(c.Input, &b)
		}
		in, ok := ParseDeclare(b)
		if ok != c.Valid {
			t.Errorf("#%d %s: TS %v, Go %v", i, c.Input, c.Valid, ok)
			continue
		}
		if !ok {
			continue
		}
		// z.iso.datetime qiymatni o‘zgartirmaydi: TS chiqishi kirish matni; Go uni ms ga kesadi.
		var in2 struct{ StartedAt string }
		json.Unmarshal(c.Input, &in2)
		want, err := time.Parse(time.RFC3339, in2.StartedAt)
		if err != nil || !in.StartedAt.Equal(want.UTC().Truncate(time.Millisecond)) || in.LessonID != c.Output.LessonID || in.Seq != c.Output.Seq || in.Size != c.Output.Size {
			t.Errorf("#%d: %+v / %v", i, in, err)
		}
	}
}
