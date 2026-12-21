package policy

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
)

type vectors struct {
	Patterns []struct {
		Input      string  `json:"input"`
		Normalized *string `json:"normalized"`
	} `json:"patterns"`
}

func loadVectors(t *testing.T) (v vectors, raw []byte) {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/migration/lesson-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v, raw
}

// shortcut: Node (ada) yaroqsiz punycode yorlig‘ini (`xn--`, `xn--a.b`) qabul qiladi, x/net/idna rad etadi.
// Bunday pattern hech bir haqiqiy manzilga mos kelmaydi; qabul qilish Go’da yangi xatti-harakat bo‘lardi.
var punycodeDivergence = map[string]bool{"xn--": true, "xn--a.b": true}

// TS normalizePattern bilan har kirish uchun bir xil natija (null — rad etilgan).
func TestNormalizePatternVectors(t *testing.T) {
	v, _ := loadVectors(t)
	if len(v.Patterns) < 80 {
		t.Fatalf("faqat %d vektor", len(v.Patterns))
	}
	for _, c := range v.Patterns {
		got, ok := NormalizePattern(c.Input)
		if punycodeDivergence[c.Input] {
			if ok {
				t.Errorf("%q: Go endi qabul qilmoqda, ro‘yxatdan olib tashlang", c.Input)
			}
			continue
		}
		switch {
		case c.Normalized == nil && ok:
			t.Errorf("%q: TS rad etgan, Go %q qaytardi", c.Input, got)
		case c.Normalized != nil && (!ok || got != *c.Normalized):
			t.Errorf("%q: TS %q, Go %q (ok=%v)", c.Input, *c.Normalized, got, ok)
		}
	}
}

type documentVector struct {
	Input     json.RawMessage `json:"input"`
	Valid     bool            `json:"valid"`
	Document  json.RawMessage `json:"document"`
	Canonical string          `json:"canonical"`
	Hash      string          `json:"hash"`
}

// TS lessonDocumentSchema va hashOf bilan bir xil qaror, saqlanadigan hujjat va content hash.
func TestLessonDocumentVectors(t *testing.T) {
	_, raw := loadVectors(t)
	var v struct{ Documents []documentVector }
	v.Documents = nil
	if err := json.Unmarshal(raw, &struct {
		Documents *[]documentVector `json:"documents"`
	}{&v.Documents}); err != nil {
		t.Fatal(err)
	}
	valid := 0
	for _, c := range v.Documents {
		var body httpx.Body
		json.Unmarshal(c.Input, &body)
		doc, ok := ParseLessonDocument(body)
		if ok != c.Valid {
			t.Errorf("%s: TS valid=%v, Go %v", c.Input, c.Valid, ok)
			continue
		}
		if !ok {
			continue
		}
		valid++
		canonical, err := canonjson.Canonical(doc)
		if err != nil || canonical != c.Canonical || doc.Hash() != c.Hash {
			t.Errorf("%s: canonical %q hash %s, kutilgan %q %s (%v)", c.Input, canonical, doc.Hash(), c.Canonical, c.Hash, err)
		}
	}
	if valid < 5 {
		t.Fatalf("faqat %d yaroqli hujjat", valid)
	}
}
