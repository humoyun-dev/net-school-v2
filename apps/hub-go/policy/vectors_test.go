package policy

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

type policyVectors struct {
	Baselines []struct {
		Input     json.RawMessage `json:"input"`
		Valid     bool            `json:"valid"`
		Canonical string          `json:"canonical"`
		Hash      string          `json:"hash"`
	} `json:"baselines"`
	Merges []struct {
		Org       json.RawMessage `json:"org"`
		Site      json.RawMessage `json:"site"`
		Canonical string          `json:"canonical"`
		Hash      string          `json:"hash"`
	} `json:"merges"`
	Rules []struct {
		Layer    string          `json:"layer"`
		Document json.RawMessage `json:"document"`
		Reporter string          `json:"reporter"`
		NoHelper bool            `json:"noHelper"`
		Expected []string        `json:"expected"`
	} `json:"rules"`
	Statuses []struct {
		Expected []string        `json:"expected"`
		Rules    json.RawMessage `json:"rules"`
		Status   string          `json:"status"`
	} `json:"statuses"`
	Receipts []struct {
		Input  json.RawMessage `json:"input"`
		Valid  bool            `json:"valid"`
		Output json.RawMessage `json:"output"`
	} `json:"receipts"`
	Suspensions []struct {
		Input  json.RawMessage `json:"input"`
		Valid  bool            `json:"valid"`
		Output json.RawMessage `json:"output"`
	} `json:"suspensions"`
}

func loadPolicyVectors(t *testing.T) policyVectors {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/migration/policy-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v policyVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// body JSON qiymat obyekt bo‘lsa Body, aks holda nil (zod strictObject uni rad etadi).
func body(raw json.RawMessage) httpx.Body {
	var b httpx.Body
	if len(raw) > 0 && raw[0] == '{' && json.Unmarshal(raw, &b) == nil {
		return b
	}
	return nil
}

func canon(t *testing.T, v any) string {
	t.Helper()
	text, err := canonjson.Canonical(v)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

func parseDoc(t *testing.T, raw json.RawMessage) *jsonord.Obj {
	t.Helper()
	if string(raw) == "null" || len(raw) == 0 {
		return nil
	}
	v, err := jsonord.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return v.(*jsonord.Obj)
}

// TS `baselineDocumentSchema` bilan har kirish uchun bir xil natija: yaroqlilik, normallashgan hujjat va uning hash’i.
func TestBaselineDocumentVectors(t *testing.T) {
	v := loadPolicyVectors(t)
	if len(v.Baselines) < 50 {
		t.Fatalf("faqat %d vektor", len(v.Baselines))
	}
	for i, c := range v.Baselines {
		doc, ok := ParseBaselineDocument(body(c.Input))
		if ok != c.Valid {
			t.Errorf("#%d %s: TS valid=%v, Go %v", i, c.Input, c.Valid, ok)
			continue
		}
		if !ok {
			continue
		}
		if got := canon(t, doc); got != c.Canonical {
			t.Errorf("#%d kanonik matn:\n TS %s\n Go %s", i, c.Canonical, got)
		}
		if got := hashOf(doc); got != c.Hash {
			t.Errorf("#%d hash TS %s, Go %s", i, c.Hash, got)
		}
	}
}

// TS `mergeBaseline` bilan bir xil samarali hujjat va hash (qurilma receipt’da shu hash’ni qaytaradi).
func TestMergeVectors(t *testing.T) {
	v := loadPolicyVectors(t)
	for i, c := range v.Merges {
		e := Merge(normalized(t, c.Org), normalized(t, c.Site))
		if got := canon(t, e); got != c.Canonical {
			t.Errorf("#%d samarali hujjat:\n TS %s\n Go %s", i, c.Canonical, got)
		}
		if got := e.Hash(); got != c.Hash {
			t.Errorf("#%d hash TS %s, Go %s", i, c.Hash, got)
		}
	}
}

// normalized TS testi kabi: avval sxema (`baselineDocumentSchema.parse`), keyin birlashtirish.
func normalized(t *testing.T, raw json.RawMessage) *jsonord.Obj {
	t.Helper()
	if string(raw) == "null" || len(raw) == 0 {
		return nil
	}
	doc, ok := ParseBaselineDocument(body(raw))
	if !ok {
		t.Fatalf("yaroqsiz hujjat: %s", raw)
	}
	return doc
}

func effectiveOf(t *testing.T, raw json.RawMessage) *Effective {
	t.Helper()
	var d struct {
		Web     EffectiveWeb     `json:"web"`
		Browser EffectiveBrowser `json:"browser"`
		OS      struct {
			StandardUser, BlockAppInstall, LockWallpaper bool
		} `json:"os"`
	}
	if err := json.Unmarshal(raw, &d); err != nil {
		t.Fatal(err)
	}
	return &Effective{Web: d.Web, Browser: d.Browser, OS: EffectiveOS{StandardUser: d.OS.StandardUser, BlockAppInstall: d.OS.BlockAppInstall, LockWallpaper: d.OS.LockWallpaper}}
}

// TS `activeRules` va policy-delivery `expectedRules` bilan bir xil kutilgan qoidalar.
func TestExpectedRulesVectors(t *testing.T) {
	v := loadPolicyVectors(t)
	for i, c := range v.Rules {
		doc := layerDoc{}
		if c.Layer == "baseline" {
			doc.baseline = effectiveOf(t, c.Document)
		} else {
			var d struct{ Web struct{ Mode string } }
			if err := json.Unmarshal(c.Document, &d); err != nil {
				t.Fatal(err)
			}
			doc.lessonMode = d.Web.Mode
		}
		got := expectedRules(c.Layer, doc, c.Reporter, c.NoHelper)
		if canon(t, got) != canon(t, c.Expected) {
			t.Errorf("#%d %s/%s noHelper=%v: TS %v, Go %v", i, c.Layer, c.Reporter, c.NoHelper, c.Expected, got)
		}
	}
}

// TS `receiptStatus` bilan bir xil natija.
func TestReceiptStatusVectors(t *testing.T) {
	v := loadPolicyVectors(t)
	for i, c := range v.Statuses {
		if got := receiptStatus(c.Expected, parseDoc(t, c.Rules)); got != c.Status {
			t.Errorf("#%d: TS %s, Go %s", i, c.Status, got)
		}
	}
}

// TS `policyReceiptSchema` bilan bir xil yaroqlilik va chiqish.
func TestReceiptVectors(t *testing.T) {
	v := loadPolicyVectors(t)
	for i, c := range v.Receipts {
		r, ok := ParseReceipt(body(c.Input))
		if ok != c.Valid {
			t.Errorf("#%d %s: TS valid=%v, Go %v", i, c.Input, c.Valid, ok)
			continue
		}
		if !ok {
			continue
		}
		var want map[string]json.RawMessage
		if err := json.Unmarshal(c.Output, &want); err != nil {
			t.Fatal(err)
		}
		got := map[string]any{"layer": r.Layer, "hash": r.Hash, "rules": r.Rules}
		if r.Layer == "lesson" {
			got["lessonId"], got["version"] = r.LessonID, r.Version
		} else {
			got["revision"] = r.Revision
			if r.Repaired != nil {
				got["repaired"] = r.Repaired
			}
		}
		var wantAny any
		json.Unmarshal(c.Output, &wantAny)
		if canon(t, got) != canon(t, wantAny) {
			t.Errorf("#%d chiqish:\n TS %s\n Go %s", i, canon(t, wantAny), canon(t, got))
		}
	}
}

// TS `createAppBlockSuspensionSchema` bilan bir xil yaroqlilik va chiqish.
func TestSuspensionVectors(t *testing.T) {
	v := loadPolicyVectors(t)
	for i, c := range v.Suspensions {
		in, ok := ParseSuspension(body(c.Input))
		if ok != c.Valid {
			t.Errorf("#%d %s: TS valid=%v, Go %v", i, c.Input, c.Valid, ok)
			continue
		}
		if !ok {
			continue
		}
		var wantAny any
		json.Unmarshal(c.Output, &wantAny)
		if got := in.request(); canon(t, got) != canon(t, wantAny) {
			t.Errorf("#%d chiqish:\n TS %s\n Go %s", i, canon(t, wantAny), canon(t, got))
		}
	}
}
