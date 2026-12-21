package auditlog

import (
	"encoding/base64"
	"encoding/json"
	"math"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// query auditQuerySchema natijasi. Bo‘sh before cursor emas (Nest `before ? ... : undefined`).
type query struct {
	siteID, actorUserID *string
	limit               int
	before, action      string
}

var actionRE = regexp.MustCompile(`^[a-z_]+\.([a-z_]+|\*)(,[a-z_]+\.([a-z_]+|\*))*$`)

// parseQuery `z.object` (noma’lum kalitlar tashlanadi). Takrorlangan kalit Express’da massiv: hamma maydon uni rad etadi
// (`Number(["1","2"])` NaN).
func parseQuery(v url.Values) (q query, valid bool) {
	one := func(key string) (value string, present, ok bool) {
		switch vals := v[key]; len(vals) {
		case 0:
			return "", false, true
		case 1:
			return vals[0], true, true
		}
		return "", true, false
	}
	uuid := func(key string) (*string, bool) {
		s, present, ok := one(key)
		if !ok || present && !httpx.StrictUUID(s) {
			return nil, false
		}
		if !present {
			return nil, true
		}
		return &s, true
	}
	var ok bool
	if q.siteID, ok = uuid("siteId"); !ok {
		return q, false
	}
	if q.actorUserID, ok = uuid("actorUserId"); !ok {
		return q, false
	}
	q.limit = 50
	if s, present, ok := one("limit"); !ok {
		return q, false
	} else if present {
		f, ok := httpx.JSNumber(s)
		if !ok || f != math.Trunc(f) || f < 1 || f > 200 {
			return q, false
		}
		q.limit = int(f)
	}
	var present bool
	if q.before, _, ok = one("before"); !ok || utf8.RuneCountInString(q.before) > 200 {
		return q, false
	}
	if q.action, present, ok = one("action"); !ok || present && (len(q.action) > 128 || !actionRE.MatchString(q.action)) {
		return q, false
	}
	return q, true
}

type cursor struct{ at, id string }

var (
	atRE   = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:\d{2})?|Z)?$`)
	uuidRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// decodeCursor base64url JSON [at, id]: Nest massivni buzadi, shuning uchun ortiqcha elementlar e’tiborga olinmaydi.
// shortcut: Node base64url dekoderi yaroqsiz belgilarni o‘tkazib yuboradi, Go qat’iy; faqat o‘zimiz yozgan cursor’lar qabul qilinadi.
func decodeCursor(value string) (cursor, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
	if err != nil {
		return cursor{}, false
	}
	var parts []json.RawMessage
	if json.Unmarshal(raw, &parts) != nil || len(parts) < 2 {
		return cursor{}, false
	}
	var at, id string
	if json.Unmarshal(parts[0], &at) != nil || json.Unmarshal(parts[1], &id) != nil ||
		!atRE.MatchString(at) || !uuidRE.MatchString(id) {
		return cursor{}, false
	}
	return cursor{at, id}, true
}

func encodeCursor(at, id string) (string, error) {
	raw, err := json.Marshal([]string{at, id})
	return base64.RawURLEncoding.EncodeToString(raw), err
}
