package policy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

const (
	maxAllowedApps = 50
	// wallpaperMaxBytes contracts WALLPAPER_MAX_BYTES.
	wallpaperMaxBytes = 10 * 1024 * 1024
)

var (
	controlChars = regexp.MustCompile(`[\x00-\x1f\x7f-\x9f]`)
)

// hashOf policy.service.ts `hashOf`: kanonik JSON’ning SHA-256 hex.
func hashOf(value any) string {
	text, err := canonjson.Canonical(value)
	if err != nil { // jsonord va struct’lar har doim marshal bo‘ladi
		panic(err)
	}
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

// ParseBaselineDocument contracts `baselineDocumentSchema` (qat’iy obyekt): natija bazaga yoziladigan normallashgan hujjat
// (pattern’lar normallashgan va takrorsiz, dastur nomlari kesilgan). Sxema xatosining tafsiloti mijozga chiqmaydi.
func ParseBaselineDocument(b httpx.Body) (*jsonord.Obj, bool) {
	if !b.Within("schemaVersion", "web", "browser", "os") {
		return nil, false
	}
	var version float64
	if raw := b["schemaVersion"]; len(raw) == 0 || raw[0] == '"' || json.Unmarshal(raw, &version) != nil || version != 1 {
		return nil, false
	}
	out := jsonord.NewObj()
	out.Set("schemaVersion", float64(1))
	if raw, present := b["web"]; present {
		var web httpx.Body
		if !object(raw, &web) || !web.Exactly([]string{"blocked"}) {
			return nil, false
		}
		blocked, ok := parsePatterns(web["blocked"])
		if !ok {
			return nil, false
		}
		list := make([]any, len(blocked)) // jsonord.Parse natijasi bilan bir xil shakl (Merge ikkalasini o‘qiydi)
		for i, pattern := range blocked {
			list[i] = pattern
		}
		out.Set("web", obj("blocked", list))
	}
	if raw, present := b["browser"]; present {
		var browser httpx.Body
		if !object(raw, &browser) || !browser.Within("managed", "incognito", "devTools") {
			return nil, false
		}
		o := jsonord.NewObj()
		if _, present := browser["managed"]; present {
			v, ok := browser.Bool("managed")
			if !ok {
				return nil, false
			}
			o.Set("managed", v)
		}
		for _, key := range []string{"incognito", "devTools"} {
			if _, present := browser[key]; present {
				v, ok := browser.Str(key)
				if !ok || v != "allowed" && v != "disabled" {
					return nil, false
				}
				o.Set(key, v)
			}
		}
		out.Set("browser", o)
	}
	if raw, present := b["os"]; present {
		var os httpx.Body
		if !object(raw, &os) || !os.Within("standardUser", "blockAppInstall", "lockWallpaper", "allowedApps", "wallpaperImage") {
			return nil, false
		}
		o := jsonord.NewObj()
		for _, key := range []string{"standardUser", "blockAppInstall", "lockWallpaper"} {
			if _, present := os[key]; present {
				v, ok := os.Bool(key)
				if !ok {
					return nil, false
				}
				o.Set(key, v)
			}
		}
		if raw, present := os["allowedApps"]; present {
			apps, ok := parseAllowedApps(raw)
			if !ok {
				return nil, false
			}
			o.Set("allowedApps", apps)
		}
		if raw, present := os["wallpaperImage"]; present {
			if string(raw) == "null" {
				o.Set("wallpaperImage", nil)
			} else {
				image, ok := parseWallpaperImage(raw)
				if !ok {
					return nil, false
				}
				o.Set("wallpaperImage", image)
			}
		}
		out.Set("os", o)
	}
	return out, true
}

func obj(key string, value any) *jsonord.Obj {
	o := jsonord.NewObj()
	o.Set(key, value)
	return o
}

// object raw JSON obyekt bo‘lsa dst ga o‘qiydi (massiv, null va oddiy qiymatlar rad etiladi).
func object(raw json.RawMessage, dst *httpx.Body) bool {
	return len(raw) > 0 && raw[0] == '{' && json.Unmarshal(raw, dst) == nil && *dst != nil
}

// jsText `z.string().trim().min(min).max(max)`: kesilgan matn uzunligi Unicode kod nuqtalarida (zod 4).
func jsText(b httpx.Body, key string, min, max int) (string, bool) {
	s, ok := b.Str(key)
	s = httpx.JSTrim(s)
	n := utf8.RuneCountInString(s)
	return s, ok && n >= min && n <= max
}

// parseAllowedApps `allowedAppSchema` ro‘yxati (50 tagacha). `*` hech qaerda yo‘q: "ZOOM*" yoki "O=*" ham butun nashriyotga ruxsat bo‘lib qoladi.
func parseAllowedApps(raw json.RawMessage) ([]any, bool) {
	var items []json.RawMessage
	if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &items) != nil || len(items) > maxAllowedApps {
		return nil, false
	}
	apps := make([]any, 0, len(items))
	for _, item := range items {
		var b httpx.Body
		if !object(item, &b) || !b.Exactly([]string{"name", "publisher", "product"}) {
			return nil, false
		}
		name, ok1 := jsText(b, "name", 1, 80)
		publisher, ok2 := jsText(b, "publisher", 3, 400)
		product, ok3 := jsText(b, "product", 1, 200)
		if !ok1 || !ok2 || !ok3 || controlChars.MatchString(name) || !validSigner(publisher, product) {
			return nil, false
		}
		app := jsonord.NewObj()
		app.Set("name", name)
		app.Set("publisher", publisher)
		app.Set("product", product)
		apps = append(apps, app)
	}
	return apps, true
}

// validSigner nashriyot va mahsulot matnining `allowedAppSchema` dagi qoidalari (uzunlikdan tashqari).
func validSigner(publisher, product string) bool {
	return !controlChars.MatchString(publisher) && !controlChars.MatchString(product) && strings.HasPrefix(publisher, "O=") &&
		!strings.Contains(publisher, "*") && !strings.Contains(product, "*")
}

// parseWallpaperImage `wallpaperImageSchema` (qat’iy): sha256, contentType (jpeg/png) va size (1…10 MiB).
func parseWallpaperImage(raw json.RawMessage) (*jsonord.Obj, bool) {
	var b httpx.Body
	if !object(raw, &b) || !b.Exactly([]string{"sha256", "contentType", "size"}) {
		return nil, false
	}
	sha, ok1 := b.Str("sha256")
	kind, ok2 := b.Str("contentType")
	size, ok3 := httpx.Int(b["size"])
	if !ok1 || !ok2 || !ok3 || !httpx.IsSHA256Hex(sha) || kind != "image/jpeg" && kind != "image/png" || size < 1 || size > wallpaperMaxBytes {
		return nil, false
	}
	image := jsonord.NewObj()
	image.Set("sha256", sha)
	image.Set("contentType", kind)
	image.Set("size", float64(size))
	return image, true
}

// Effective domain `EffectiveBaseline` (mergeBaseline natijasi); maydon tartibi Nest obyektidagidek (ETag va hash shunga bog‘liq emas,
// lekin javob baytlari bog‘liq). AllowedApps elementlari va WallpaperImage bazadagi (jsonb) tartibda.
type Effective struct {
	Web     EffectiveWeb     `json:"web"`
	Browser EffectiveBrowser `json:"browser"`
	OS      EffectiveOS      `json:"os"`
}

type EffectiveWeb struct {
	Blocked []string `json:"blocked"`
}

type EffectiveBrowser struct {
	Managed   bool   `json:"managed"`
	Incognito string `json:"incognito"`
	DevTools  string `json:"devTools"`
}

type EffectiveOS struct {
	StandardUser    bool           `json:"standardUser"`
	BlockAppInstall bool           `json:"blockAppInstall"`
	LockWallpaper   bool           `json:"lockWallpaper"`
	AllowedApps     []*jsonord.Obj `json:"allowedApps"`
	WallpaperImage  *jsonord.Obj   `json:"wallpaperImage"`
}

// Hash `hashOf(document)`.
func (e *Effective) Hash() string { return hashOf(e) }

// jsCompare JS `a < b` (UTF-16 kod birliklari): default `.sort()` shunday tartiblaydi.
func jsCompare(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

// path hujjatdan ichma-ich qiymatni oladi; yo‘l uzilsa nil (`doc.os?.blockAppInstall`).
func path(doc *jsonord.Obj, keys ...string) any {
	var v any = doc
	for _, k := range keys {
		o, ok := v.(*jsonord.Obj)
		if !ok || o == nil {
			return nil
		}
		v = o.Get(k)
	}
	return v
}

// Merge domain `mergeBaseline(org, site)`: qattiqrog‘i yutadi, site tashkilot cheklovini bo‘shata olmaydi. Istisno: `os.allowedApps`
// birlashadi (ADR 0022). nil — o‘sha ko‘lamda hujjat yo‘q.
// shortcut: dastur kaliti JS `toUpperCase()` o‘rniga Go `strings.ToUpper` (ß kabi maxsus katta harfga o‘tish farqi); AppLocker nashriyotchi
// va mahsulot nomlarida uchramaydi.
func Merge(org, site *jsonord.Obj) *Effective {
	var docs []*jsonord.Obj
	for _, d := range []*jsonord.Obj{org, site} {
		if d != nil {
			docs = append(docs, d)
		}
	}
	anyDoc := func(keys ...string) bool {
		for _, d := range docs {
			if path(d, keys...) == true {
				return true
			}
		}
		return false
	}
	disabled := func(keys ...string) string {
		for _, d := range docs {
			if path(d, keys...) == "disabled" {
				return "disabled"
			}
		}
		return "allowed"
	}
	e := &Effective{
		Web:     EffectiveWeb{Blocked: []string{}},
		Browser: EffectiveBrowser{anyDoc("browser", "managed"), disabled("browser", "incognito"), disabled("browser", "devTools")},
		OS: EffectiveOS{StandardUser: anyDoc("os", "standardUser"), BlockAppInstall: anyDoc("os", "blockAppInstall"),
			LockWallpaper: anyDoc("os", "lockWallpaper"), AllowedApps: []*jsonord.Obj{}},
	}
	for _, d := range docs {
		list, _ := path(d, "web", "blocked").([]any)
		for _, item := range list {
			if s, ok := item.(string); ok && !slices.Contains(e.Web.Blocked, s) {
				e.Web.Blocked = append(e.Web.Blocked, s)
			}
		}
	}
	slices.SortFunc(e.Web.Blocked, jsCompare)
	type keyed struct {
		key string
		app *jsonord.Obj
	}
	var apps []keyed
	for _, d := range docs {
		list, _ := path(d, "os", "allowedApps").([]any)
		for _, item := range list {
			app, ok := item.(*jsonord.Obj)
			if !ok {
				continue
			}
			publisher, _ := app.Get("publisher").(string)
			product, _ := app.Get("product").(string)
			key := strings.ToUpper(publisher) + "\x00" + strings.ToUpper(product)
			if !slices.ContainsFunc(apps, func(k keyed) bool { return k.key == key }) { // birinchi nom qoladi
				apps = append(apps, keyed{key, app})
			}
		}
	}
	slices.SortFunc(apps, func(a, b keyed) int { return jsCompare(a.key, b.key) })
	for _, k := range apps {
		e.OS.AllowedApps = append(e.OS.AllowedApps, k.app)
	}
	// Birlashmaydi (bitta rasm): sayt rasmi tashkilotnikidan ustun; null/yo‘q — tashkilotnikini qoldiradi.
	for _, d := range docs {
		if image, ok := path(d, "os", "wallpaperImage").(*jsonord.Obj); ok && image != nil {
			e.OS.WallpaperImage = image
		}
	}
	return e
}

// BlocksAppInstall `document.os.blockAppInstall === true`.
func BlocksAppInstall(doc *jsonord.Obj) bool { return path(doc, "os", "blockAppInstall") == true }
