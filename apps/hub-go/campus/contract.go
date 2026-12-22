package campus

// contracts `api/v1/campus.ts` sxemalarining Go ko‘rinishi. Tafsilot mijozga chiqmaydi: hammasi validation_failed.
// Qiymatlar jsonord daraxti (JSON.parse kabi): sonlar float64, obyektlar *jsonord.Obj.

import (
	"math"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
)

const maxSafe = 1<<53 - 1

// fields `z.strictObject`: required kalitlarning hammasi bor, boshqasi (optional’dan tashqari) yo‘q.
func fields(v any, required []string, optional ...string) (*jsonord.Obj, bool) {
	o, ok := v.(*jsonord.Obj)
	if !ok {
		return nil, false
	}
	found := 0
	for _, k := range o.Keys() {
		if slices.Contains(required, k) {
			found++
		} else if !slices.Contains(optional, k) {
			return nil, false
		}
	}
	return o, found == len(required)
}

// str `z.string().max(max)` (uzunlik kod nuqtalarida, httpx.Body.Text kabi).
func str(v any, max int) (string, bool) {
	s, ok := v.(string)
	return s, ok && utf8.RuneCountInString(s) <= max
}

func isUUID(v any) bool {
	s, ok := v.(string)
	return ok && httpx.StrictUUID(s)
}

func isTime(v any) bool {
	s, ok := v.(string)
	if ok {
		_, ok = httpx.ParseDateTime(s)
	}
	return ok
}

// integer `z.int().min(min).max(max)`.
func integer(v any, min, max float64) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < min || f > max || math.Abs(f) > maxSafe {
		return 0, false
	}
	return int64(f), true
}

// list `z.array(...).max(max)`: har element each’dan o‘tadi.
func list(v any, max int, each func(any) bool) ([]any, bool) {
	items, ok := v.([]any)
	if !ok || len(items) > max {
		return nil, false
	}
	for _, item := range items {
		if !each(item) {
			return nil, false
		}
	}
	return items, true
}

// orNull `.nullable()`.
func orNull(v any, check func(any) bool) bool { return v == nil || check(v) }

func text(max int) func(any) bool {
	return func(v any) bool { _, ok := str(v, max); return ok }
}

func count(v any) bool { _, ok := integer(v, 0, maxSafe); return ok }

// parsePairing `createCampusPairingSchema`: nom qirqiladi, 1–100.
func parsePairing(v any) (string, bool) {
	o, ok := fields(v, []string{"name"})
	if !ok {
		return "", false
	}
	name, ok := o.Get("name").(string)
	name = httpx.JSTrim(name)
	n := utf8.RuneCountInString(name)
	return name, ok && n >= 1 && n <= 100
}

// parseClaim `campusClaimSchema`.
func parseClaim(v any) (token, publicKey string, ok bool) {
	o, ok := fields(v, []string{"token", "publicKey"})
	if !ok {
		return "", "", false
	}
	token, okToken := str(o.Get("token"), 200)
	publicKey, okKey := o.Get("publicKey").(string)
	return token, publicKey, okToken && utf8.RuneCountInString(token) >= 20 && okKey
}

// campusScope `campusPowerScopeSchema`: tashkilot ko‘lami yo‘q.
func campusScope(v any) (power.Scope, bool) {
	raw, err := jsonord.Marshal(v)
	if err != nil {
		return power.Scope{}, false
	}
	scope, ok := power.ParseScope(raw)
	return scope, ok && scope.Kind != "organization"
}

// powerPayload `campusPowerPayloadSchema`.
func powerPayload(v any) (power.Request, bool) {
	var r power.Request
	o, ok := fields(v, []string{"type", "scope", "confirmDeviceCount"})
	if !ok {
		return r, false
	}
	if r.Type, ok = o.Get("type").(string); !ok || !power.ValidType(r.Type) {
		return r, false
	}
	if r.Scope, ok = campusScope(o.Get("scope")); !ok {
		return r, false
	}
	n, ok := integer(o.Get("confirmDeviceCount"), 0, maxSafe)
	confirm := int(n)
	r.Confirm = &confirm
	return r, ok
}

// baselineDocument `baselineDocumentSchema`: normallashgan hujjat.
func baselineDocument(v any) (*jsonord.Obj, bool) {
	o, ok := v.(*jsonord.Obj)
	if !ok {
		return nil, false
	}
	body := httpx.Body{}
	for _, k := range o.Keys() {
		raw, err := jsonord.Marshal(o.Get(k))
		if err != nil {
			return nil, false
		}
		body[k] = raw
	}
	return policy.ParseBaselineDocument(body)
}

type baselineInput struct {
	siteID   string
	expected *int // null — binoda hali siyosat yo‘q
	document *jsonord.Obj
	confirm  *int
}

// baselinePayload `campusBaselinePayloadSchema`.
func baselinePayload(v any) (baselineInput, bool) {
	var in baselineInput
	o, ok := fields(v, []string{"siteId", "expectedVersion", "document"}, "confirmDeviceCount")
	if !ok || !isUUID(o.Get("siteId")) {
		return in, false
	}
	in.siteID = o.Get("siteId").(string)
	if raw := o.Get("expectedVersion"); raw != nil {
		n, ok := integer(raw, 1, maxSafe)
		if !ok {
			return in, false
		}
		expected := int(n)
		in.expected = &expected
	}
	if in.document, ok = baselineDocument(o.Get("document")); !ok {
		return in, false
	}
	if o.Has("confirmDeviceCount") {
		n, ok := integer(o.Get("confirmDeviceCount"), 0, maxSafe)
		if !ok {
			return in, false
		}
		confirm := int(n)
		in.confirm = &confirm
	}
	return in, true
}

var softwareTypes = []string{"install", "uninstall", "update"}

type softwareInput struct {
	kind      string // install | uninstall | update
	scope     power.Scope
	batchSize int
	confirm   int
}

func softwareCommon(o *jsonord.Obj) (softwareInput, bool) {
	var in softwareInput
	var ok bool
	if in.kind, ok = o.Get("type").(string); !ok || !slices.Contains(softwareTypes, in.kind) {
		return in, false
	}
	if in.scope, ok = campusScope(o.Get("scope")); !ok {
		return in, false
	}
	size, ok := integer(o.Get("batchSize"), 1, 500)
	if !ok {
		return in, false
	}
	n, ok := integer(o.Get("confirmDeviceCount"), 0, maxSafe)
	in.batchSize, in.confirm = int(size), int(n)
	return in, ok
}

type packageRef struct {
	id, kind, name, version, fileName, sha256 string
	size                                      int64
}

// softwarePayload `campusSoftwarePayloadSchema` (markaz to‘ldirgan `package` bilan).
func softwarePayload(v any) (softwareInput, packageRef, bool) {
	var pkg packageRef
	o, ok := fields(v, []string{"type", "package", "scope", "batchSize", "confirmDeviceCount"})
	if !ok {
		return softwareInput{}, pkg, false
	}
	in, ok := softwareCommon(o)
	if !ok {
		return in, pkg, false
	}
	p, ok := fields(o.Get("package"), []string{"id", "kind", "name", "version", "fileName", "size", "sha256"})
	if !ok || !isUUID(p.Get("id")) {
		return in, pkg, false
	}
	pkg.id = p.Get("id").(string)
	var okKind, okName, okVersion, okFile, okSha bool
	pkg.kind, okKind = p.Get("kind").(string)
	pkg.name, okName = p.Get("name").(string)
	pkg.version, okVersion = p.Get("version").(string)
	pkg.fileName, okFile = p.Get("fileName").(string)
	pkg.sha256, okSha = p.Get("sha256").(string)
	size, okSize := integer(p.Get("size"), 1, maxSafe)
	pkg.size = size
	return in, pkg, okKind && slices.Contains([]string{"msi", "deb", "rpm", "pkg", "netschool"}, pkg.kind) && okName &&
		okVersion && okFile && okSha && httpx.IsSHA256Hex(pkg.sha256) && okSize
}

type createInput struct {
	kind    string
	payload *jsonord.Obj // zod natijasi: bazaga va idempotentlik hash’iga shu yoziladi
	power   power.Request
	base    baselineInput
	soft    softwareInput
	// packageID faqat software so‘rovida.
	packageID string
}

// parseAction `createCampusActionSchema`.
func parseAction(v any) (createInput, bool) {
	var in createInput
	o, ok := fields(v, []string{"kind", "payload"})
	if !ok {
		return in, false
	}
	in.kind, _ = o.Get("kind").(string)
	if in.payload, ok = o.Get("payload").(*jsonord.Obj); !ok {
		return in, false
	}
	switch in.kind {
	case "power":
		in.power, ok = powerPayload(in.payload)
	case "baseline":
		if in.base, ok = baselinePayload(in.payload); ok {
			in.payload = in.payload.Clone()
			in.payload.Set("document", in.base.document)
		}
	case "software":
		var p *jsonord.Obj
		if p, ok = fields(in.payload, []string{"type", "packageId", "scope", "batchSize", "confirmDeviceCount"}); ok {
			in.soft, ok = softwareCommon(p)
			ok = ok && isUUID(p.Get("packageId"))
			in.packageID, _ = p.Get("packageId").(string)
		}
	default:
		ok = false
	}
	return in, ok
}

var rooms = []string{"id", "siteId", "name"}

// parseSnapshot `campusSnapshotSchema` (superRefine bilan); baseline hujjatlari normallashtirilgan holda qoladi.
// siteIDs — kichik harfli, takrorsiz.
func parseSnapshot(v any) (siteIDs []string, ok bool) {
	o, ok := fields(v, []string{"hubVersion", "takenAt", "sites", "rooms", "devices", "activeLessons"})
	if !ok || !text(100)(o.Get("hubVersion")) || !isTime(o.Get("takenAt")) || !count(o.Get("activeLessons")) {
		return nil, false
	}
	sites := map[string]bool{}
	if _, ok := list(o.Get("sites"), 100, func(v any) bool {
		s, ok := fields(v, []string{"id", "name"}, "baseline")
		if !ok || !isUUID(s.Get("id")) || !text(200)(s.Get("name")) {
			return false
		}
		if id := strings.ToLower(s.Get("id").(string)); !sites[id] {
			sites[id] = true
			siteIDs = append(siteIDs, id)
		}
		if !s.Has("baseline") || s.Get("baseline") == nil {
			return true
		}
		b, ok := fields(s.Get("baseline"), []string{"version", "document"})
		if !ok {
			return false
		}
		if _, ok := integer(b.Get("version"), 1, maxSafe); !ok {
			return false
		}
		document, ok := baselineDocument(b.Get("document"))
		if ok {
			b.Set("document", document)
		}
		return ok
	}); !ok {
		return nil, false
	}
	roomSite := map[string]string{}
	orphan := false
	if _, ok := list(o.Get("rooms"), 2000, func(v any) bool {
		r, ok := fields(v, rooms)
		if !ok || !isUUID(r.Get("id")) || !isUUID(r.Get("siteId")) || !text(200)(r.Get("name")) {
			return false
		}
		site := strings.ToLower(r.Get("siteId").(string))
		roomSite[strings.ToLower(r.Get("id").(string))] = site
		orphan = orphan || !sites[site]
		return true
	}); !ok || orphan {
		return nil, false
	}
	_, ok = list(o.Get("devices"), 5000, func(v any) bool {
		d, ok := fields(v, []string{"id", "siteId", "roomId", "hostname", "os", "online", "lastSeenAt", "helperVersion", "policy"})
		if !ok || !isUUID(d.Get("id")) || !isUUID(d.Get("siteId")) || !orNull(d.Get("roomId"), isUUID) ||
			!text(255)(d.Get("hostname")) || !orNull(d.Get("os"), text(200)) || !orNull(d.Get("lastSeenAt"), isTime) ||
			!orNull(d.Get("helperVersion"), text(100)) {
			return false
		}
		if _, ok := d.Get("online").(bool); !ok {
			return false
		}
		if !orNull(d.Get("policy"), func(v any) bool {
			p, ok := fields(v, []string{"applied", "failed", "unsupported", "pending"})
			return ok && count(p.Get("applied")) && count(p.Get("failed")) && count(p.Get("unsupported")) && count(p.Get("pending"))
		}) {
			return false
		}
		site := strings.ToLower(d.Get("siteId").(string))
		room, _ := d.Get("roomId").(string)
		return sites[site] && (room == "" || roomSite[strings.ToLower(room)] == site)
	})
	return siteIDs, ok
}

// auditEvent `campusAuditEventSchema`.
func auditEvent(v any) bool {
	e, ok := fields(v, []string{"id", "siteId", "actorUserId", "action", "targetType", "targetId", "result", "correlationId", "details", "at"})
	if !ok {
		return false
	}
	result, _ := e.Get("result").(string)
	_, details := e.Get("details").(*jsonord.Obj)
	return isUUID(e.Get("id")) && orNull(e.Get("siteId"), isUUID) && orNull(e.Get("actorUserId"), isUUID) &&
		text(100)(e.Get("action")) && orNull(e.Get("targetType"), text(100)) && orNull(e.Get("targetId"), text(200)) &&
		slices.Contains([]string{"allowed", "denied", "failed", "succeeded"}, result) && text(200)(e.Get("correlationId")) &&
		details && isTime(e.Get("at"))
}

// Result `campusActionResultSchema`.
type actionResult struct {
	ID      string       `json:"id"`
	Version *int         `json:"version,omitempty"`
	Status  string       `json:"status"`
	Code    *string      `json:"code"`
	Summary *jsonord.Obj `json:"summary"`
}

func parseResult(v any) (actionResult, bool) {
	var r actionResult
	o, ok := fields(v, []string{"id", "status", "code", "summary"}, "version")
	if !ok || !isUUID(o.Get("id")) {
		return r, false
	}
	r.ID = o.Get("id").(string)
	r.Status, _ = o.Get("status").(string)
	if o.Has("version") {
		n, ok := integer(o.Get("version"), 1, math.MaxInt32)
		if !ok {
			return r, false
		}
		version := int(n)
		r.Version = &version
	}
	if code := o.Get("code"); code != nil {
		s, ok := str(code, 100)
		if !ok {
			return r, false
		}
		r.Code = &s
	}
	r.Summary, ok = o.Get("summary").(*jsonord.Obj)
	return r, ok && slices.Contains([]string{"done", "failed", "rejected", "running"}, r.Status)
}

type syncInput struct {
	snapshot *jsonord.Obj
	siteIDs  []string
	audit    []any
	results  []actionResult
}

// parseSync `campusSyncSchema`; actionResults ixtiyoriy (1-bo‘lak kampuslari).
func parseSync(v any) (syncInput, bool) {
	var in syncInput
	o, ok := fields(v, []string{"snapshot", "audit"}, "actionResults")
	if !ok {
		return in, false
	}
	if in.siteIDs, ok = parseSnapshot(o.Get("snapshot")); !ok {
		return in, false
	}
	in.snapshot = o.Get("snapshot").(*jsonord.Obj)
	if in.audit, ok = list(o.Get("audit"), 500, auditEvent); !ok {
		return in, false
	}
	if o.Has("actionResults") {
		if _, ok = list(o.Get("actionResults"), 100, func(v any) bool {
			r, ok := parseResult(v)
			in.results = append(in.results, r)
			return ok
		}); !ok {
			return in, false
		}
	}
	return in, true
}

// delivered `campusDeliveredActionSchema`: tur va payload erkin (kampus noma’lumini o‘zi rad etadi).
type delivered struct {
	ID          string    `json:"id"`
	Kind        string    `json:"kind"`
	Payload     any       `json:"payload"`
	RequestedBy requester `json:"requestedBy"`
	ExpiresAt   string    `json:"expiresAt"`
}

type requester struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type cursor struct {
	At string `json:"at"`
	ID string `json:"id"`
}

// parseSyncResult `campusSyncResultSchema` (kampus tomoni): tashqi obyekt qat’iy emas.
func parseSyncResult(v any) (ack *cursor, actions []delivered, ok bool) {
	o, ok := v.(*jsonord.Obj)
	if !ok || !o.Has("auditCursor") {
		return nil, nil, false
	}
	if raw := o.Get("auditCursor"); raw != nil {
		c, ok := fields(raw, []string{"at", "id"})
		if !ok || !isTime(c.Get("at")) || !isUUID(c.Get("id")) {
			return nil, nil, false
		}
		ack = &cursor{At: c.Get("at").(string), ID: c.Get("id").(string)}
	}
	if !o.Has("actions") {
		return ack, nil, true
	}
	_, ok = list(o.Get("actions"), 20, func(v any) bool {
		a, ok := parseDelivered(v)
		actions = append(actions, a)
		return ok
	})
	return ack, actions, ok
}

// parseDelivered bitta yetkazilgan amal (sync javobi va software receipt’ida saqlangan shakl).
func parseDelivered(v any) (delivered, bool) {
	var d delivered
	a, ok := v.(*jsonord.Obj)
	if !ok {
		return d, false
	}
	by, ok := a.Get("requestedBy").(*jsonord.Obj)
	if !ok || !isUUID(by.Get("id")) || !isUUID(a.Get("id")) || !isTime(a.Get("expiresAt")) {
		return d, false
	}
	name, okName := by.Get("name").(string)
	kind, okKind := str(a.Get("kind"), 100)
	d = delivered{ID: a.Get("id").(string), Kind: kind, Payload: a.Get("payload"),
		RequestedBy: requester{ID: by.Get("id").(string), Name: name}, ExpiresAt: a.Get("expiresAt").(string)}
	return d, okName && okKind
}
