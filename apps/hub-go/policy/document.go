package policy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
)

// maxPolicyPatterns contracts MAX_POLICY_PATTERNS.
const maxPolicyPatterns = 500

// LessonDocument contracts `lessonDocumentSchema` natijasi: pattern’lar normallashgan va takrorsiz, ya’ni bazaga yoziladigan hujjat.
type LessonDocument struct {
	SchemaVersion int       `json:"schemaVersion"`
	Web           LessonWeb `json:"web"`
}

type LessonWeb struct {
	Mode     string   `json:"mode"`
	Patterns []string `json:"patterns"`
}

// Hash policy.service.ts `hashOf`: kanonik JSON’ning SHA-256 hex.
func (d LessonDocument) Hash() string {
	text, err := canonjson.Canonical(d)
	if err != nil { // struct har doim marshal bo‘ladi
		panic(err)
	}
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

// ParseLessonDocument `z.strictObject({ schemaVersion: z.literal(1), web: z.strictObject({ mode, patterns }) })`.
// Sxema xatosining tafsiloti mijozga chiqmaydi, shuning uchun faqat ok qaytadi.
func ParseLessonDocument(b httpx.Body) (LessonDocument, bool) {
	var d LessonDocument
	if !b.Exactly([]string{"schemaVersion", "web"}) {
		return d, false
	}
	// z.literal(1): JSON `1.0` ham JS’da 1.
	var version float64
	if raw := b["schemaVersion"]; len(raw) == 0 || raw[0] == '"' || json.Unmarshal(raw, &version) != nil || version != 1 {
		return d, false
	}
	var web httpx.Body
	if raw := b["web"]; len(raw) == 0 || raw[0] != '{' || json.Unmarshal(raw, &web) != nil || !web.Exactly([]string{"mode", "patterns"}) {
		return d, false
	}
	mode, ok := web.Str("mode")
	if !ok || !slices.Contains([]string{"off", "allowlist", "blocklist"}, mode) {
		return d, false
	}
	patterns, ok := parsePatterns(web["patterns"])
	if !ok {
		return d, false
	}
	return LessonDocument{SchemaVersion: 1, Web: LessonWeb{Mode: mode, Patterns: patterns}}, true
}

// parsePatterns `patternListSchema`: 500 tagacha satr (har biri normallashadi), takrorsiz (birinchi uchragan tartib).
// Uzunlik normallashdan oldin tekshiriladi (`.max(500)` `.transform` dan oldin).
func parsePatterns(raw json.RawMessage) ([]string, bool) {
	var items []json.RawMessage
	if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &items) != nil || len(items) > maxPolicyPatterns {
		return nil, false
	}
	patterns := make([]string, 0, len(items))
	for _, raw := range items {
		var s string
		if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
			return nil, false
		}
		normalized, ok := NormalizePattern(s)
		if !ok {
			return nil, false
		}
		if !slices.Contains(patterns, normalized) { // `[...new Set(list)]`
			patterns = append(patterns, normalized)
		}
	}
	return patterns, true
}
