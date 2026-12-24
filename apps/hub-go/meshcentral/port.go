package meshcentral

import (
	"context"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
)

// SiteScope bitta bino bitta MeshCentral instance va domain’ga bog‘langan; "" — default domain (node-id.ts).
type SiteScope struct{ InstanceID, DomainID string }

// UpstreamRef domain UpstreamDeviceRef.
type UpstreamRef struct{ InstanceID, DomainID, NodeID string }

// DeviceSnapshot domain DeviceSnapshot. Hostname — MeshCentral `host` (agent manzili bo‘lishi mumkin), ComputerName — `rname`.
type DeviceSnapshot struct {
	Upstream      UpstreamRef
	Name          string
	Hostname      *string
	ComputerName  *string
	MeshGroupID   string
	OSDescription *string
	AgentOnline   bool
	// AgentConnectedAt agentning hozirgi ulanishi boshlangan vaqt (ms); oflayn yoki noma’lum bo‘lsa nil.
	AgentConnectedAt *float64
	PowerState       string // on | sleep | off | unknown
}

// DeviceBinding admin tasdiqlagan Companion qurilma ↔ MeshAgent node.
type DeviceBinding struct {
	SiteID, DeviceID string
	Upstream         UpstreamRef
}

// EnrollmentResult Status: "bound" (Snapshot bilan) yoki "node_not_found".
type EnrollmentResult struct {
	Status   string
	Snapshot *DeviceSnapshot
}

// DeviceEvent Type: device.connectivity (AgentOnline, PowerState bilan), device.added|changed|removed yoki resync.
type DeviceEvent struct {
	Type        string
	Upstream    UpstreamRef
	AgentOnline bool
	PowerState  string
}

// PowerRequest server tayyorlagan, ruxsati tekshirilgan bitta node uchun quvvat so‘rovi. Type: shutdown|reboot|sleep|wake.
type PowerRequest struct {
	SiteID   string
	Upstream UpstreamRef
	Type     string
}

// ForcedPowerRequest yumshoq amal to‘silganda yuboriladigan majburiy buyruq. Type: shutdown|reboot, Platform: windows|posix.
type ForcedPowerRequest struct {
	SiteID         string
	Upstream       UpstreamRef
	Type, Platform string
}

// PowerResult Accepted — MeshCentral qabul qildi (bajarilgani kuzatuv bilan aniqlanadi), aks holda Reason:
// wake_unsupported | node_missing.
type PowerResult struct {
	Accepted bool
	Reason   string
}

// Port packages/domain DeviceManagementPort (spec §5.1). Desktop sessiyalari Viewer orqali.
type Port interface {
	ListDevices(ctx context.Context, siteID string) ([]DeviceSnapshot, error)
	// ReconcileEnrollment node site scope’ida mavjudligini tekshiradi; upstream’da hech narsa o‘zgartirmaydi.
	ReconcileEnrollment(ctx context.Context, binding DeviceBinding) (EnrollmentResult, error)
	// FindDeviceGroup shu nomdagi agent guruhining mesh id’si; yo‘q bo‘lsa "". Guruh yaratmaydi.
	FindDeviceGroup(ctx context.Context, name string) (string, error)
	SubscribeDeviceEvents(handler func(DeviceEvent)) (unsubscribe func())
	RequestPowerAction(ctx context.Context, request PowerRequest) (PowerResult, error)
	ForcePowerAction(ctx context.Context, request ForcedPowerRequest) error
}

// Factory site → scope xaritasi bilan Port yaratadi (Nest DeviceManagementFactory).
type Factory func(sites map[string]SiteScope) Port

// Upstream meshctrl.js devicepower: 2 — o‘chirish, 3 — qayta yuklash, 4 — uxlatish.
var powerActionType = map[string]int{"shutdown": 2, "reboot": 3, "sleep": 4}

// runcommands type: 1 — Windows cmd, 3 — Linux/BSD/macOS shell (meshuser.js). Faqat shu qat’iy buyruqlar, foydalanuvchi matni yo‘q.
var forcedCommand = map[string]map[string]struct {
	shell int
	cmds  string
}{
	"windows": {"shutdown": {1, "shutdown /s /f /t 0"}, "reboot": {1, "shutdown /r /f /t 0"}},
	"posix":   {"shutdown": {3, "shutdown -h now"}, "reboot": {3, "shutdown -r now"}},
}

var usedDevices = regexp.MustCompile(`^Used \d+ device\(s\)`)

// wakeResult wakedevices bitta node uchun diagnostik matn qaytaradi (meshuser.js).
func wakeResult(result any) (PowerResult, error) {
	text, isText := result.(string)
	switch {
	case isText && (text == "ok" || usedDevices.MatchString(text)):
		return PowerResult{Accepted: true}, nil
	case text == "No known MAC addresses for this device" || text == "No network information for this device":
		return PowerResult{Reason: "wake_unsupported"}, nil
	case text == "Invalid nodeid" || text == "Invalid domain":
		return PowerResult{Reason: "node_missing"}, nil
	}
	return PowerResult{}, newError(CodeInvalidMessage, "Unexpected wakedevices reply", map[string]any{"result": result})
}

// DeviceManagement bitta MeshCentral instance ustidagi inventar va hodisalar (device-management.ts).
type DeviceManagement struct {
	client Requester
	sites  map[string]SiteScope
}

func NewDeviceManagement(client Requester, sites map[string]SiteScope) *DeviceManagement {
	return &DeviceManagement{client: client, sites: sites}
}

func (m *DeviceManagement) ListDevices(ctx context.Context, siteID string) ([]DeviceSnapshot, error) {
	scope, ok := m.sites[siteID]
	if !ok {
		return nil, newError(CodeScopeDenied, "Unknown site: "+siteID)
	}
	msg, err := m.client.Request(ctx, "nodes", nil, false)
	if err != nil {
		return nil, err
	}
	return MapNodes(msg, scope)
}

func (m *DeviceManagement) FindDeviceGroup(ctx context.Context, name string) (string, error) {
	return findDeviceGroup(ctx, m.client, name)
}

func (m *DeviceManagement) scoped(siteID string, up UpstreamRef) (UpstreamRef, error) {
	scope, ok := m.sites[siteID]
	if !ok || scope.InstanceID != up.InstanceID || scope.DomainID != up.DomainID {
		return up, newError(CodeScopeDenied, "Node is outside the site scope")
	}
	return up, nil
}

func (m *DeviceManagement) ReconcileEnrollment(ctx context.Context, b DeviceBinding) (EnrollmentResult, error) {
	if _, err := m.scoped(b.SiteID, b.Upstream); err != nil {
		return EnrollmentResult{}, err
	}
	snapshots, err := m.ListDevices(ctx, b.SiteID)
	if err != nil {
		return EnrollmentResult{}, err
	}
	for i := range snapshots {
		if snapshots[i].Upstream.NodeID == b.Upstream.NodeID {
			return EnrollmentResult{Status: "bound", Snapshot: &snapshots[i]}, nil
		}
	}
	return EnrollmentResult{Status: "node_not_found"}, nil
}

// RequestPowerAction har chaqiruv bitta node uchun: ko‘p nodeid’li poweraction bitta responseid bilan bir nechta javob yuboradi.
// poweraction javobi huquq tekshiruvidan oldin 'ok' — bajarilgani faqat kuzatuv bilan aniqlanadi.
func (m *DeviceManagement) RequestPowerAction(ctx context.Context, r PowerRequest) (PowerResult, error) {
	up, err := m.scoped(r.SiteID, r.Upstream)
	if err != nil {
		return PowerResult{}, err
	}
	nodeids := []string{FormatNodeID(up)}
	if r.Type == "wake" {
		// Klient 'ok' bo‘lmagan result’ni upstream_rejected qiladi; diagnostik matn Detail’da.
		msg, err := m.client.Request(ctx, "wakedevices", map[string]any{"nodeids": nodeids}, false)
		var result any = "ok"
		var e *Error
		switch {
		case err == nil:
			var reply struct{ Result any }
			json.Unmarshal(msg, &reply)
			if reply.Result != nil {
				result = reply.Result
			}
		case asError(err, &e) && e.Code == CodeRejected:
			result = e.Detail
		default:
			return PowerResult{}, err
		}
		return wakeResult(result)
	}
	action, ok := powerActionType[r.Type]
	if !ok {
		return PowerResult{}, newError(CodeInvalidMessage, "Unknown power action: "+r.Type)
	}
	msg, err := m.client.Request(ctx, "poweraction", map[string]any{"nodeids": nodeids, "actiontype": action}, false)
	if err != nil {
		return PowerResult{}, err
	}
	var reply map[string]any
	json.Unmarshal(msg, &reply)
	if reply["result"] != "ok" {
		return PowerResult{}, newError(CodeInvalidMessage, "Unexpected poweraction reply", reply)
	}
	return PowerResult{Accepted: true}, nil
}

// ForcePowerAction MeshCentral `poweraction` `forced` ni agentga uzatmaydi: majburiy amal qat’iy buyruq bilan runcommands
// orqali SYSTEM huquqida. Server muvaffaqiyatda `result: 'OK'` qaytaradi (klient uni rad deb o‘qiydi).
func (m *DeviceManagement) ForcePowerAction(ctx context.Context, r ForcedPowerRequest) error {
	up, err := m.scoped(r.SiteID, r.Upstream)
	if err != nil {
		return err
	}
	command, ok := forcedCommand[r.Platform][r.Type]
	if !ok {
		return newError(CodeInvalidMessage, "Unknown forced power action")
	}
	_, err = m.client.Request(ctx, "runcommands", map[string]any{"nodeids": []string{FormatNodeID(up)}, "type": command.shell,
		"cmds": command.cmds, "runAsUser": 0}, false)
	if rejected(err, "OK") {
		return nil
	}
	return err
}

func (m *DeviceManagement) SubscribeDeviceEvents(handler func(DeviceEvent)) func() {
	var scopes []SiteScope
	for _, s := range m.sites {
		if !slices.Contains(scopes, s) {
			scopes = append(scopes, s)
		}
	}
	offMessage := m.client.OnMessage(func(msg json.RawMessage) {
		for _, scope := range scopes {
			if e, ok := ParseDeviceEvent(msg, scope); ok {
				handler(e)
			}
		}
	})
	offResync := m.client.OnResync(func() { handler(DeviceEvent{Type: "resync"}) })
	return func() {
		offMessage()
		offResync()
	}
}

func asError(err error, target **Error) bool {
	e, ok := err.(*Error)
	if ok {
		*target = e
	}
	return ok
}

var nodeIDPattern = regexp.MustCompile(`^node/([^/]*)/([^/]+)$`)

// ParseNodeID node-id.ts parseNodeId: boshqa domain’dagi node scope_denied.
func ParseNodeID(raw string, scope SiteScope) (UpstreamRef, error) {
	m := nodeIDPattern.FindStringSubmatch(raw)
	if m == nil {
		return UpstreamRef{}, newError(CodeInvalidMessage, "Invalid node id: "+raw)
	}
	if m[1] != scope.DomainID {
		return UpstreamRef{}, newError(CodeScopeDenied, "Node belongs to another domain")
	}
	return UpstreamRef{InstanceID: scope.InstanceID, DomainID: m[1], NodeID: m[2]}, nil
}

func FormatNodeID(r UpstreamRef) string { return "node/" + r.DomainID + "/" + r.NodeID }

const connAgent = 1

func isAgentOnline(conn *float64) bool { return conn != nil && int64(*conn)&connAgent == connAgent }

// toPowerState pwr: 1 = on; 2-5 = sleep/hibernate; 6 = soft-off; boshqasi noma’lum.
func toPowerState(pwr *float64) string {
	switch {
	case pwr == nil:
		return "unknown"
	case *pwr == 1:
		return "on"
	case *pwr >= 2 && *pwr <= 5:
		return "sleep"
	case *pwr == 6:
		return "off"
	}
	return "unknown"
}

// node map-nodes.ts nodeSchema; offline qurilmada conn/agct/pwr/osdesc umuman kelmaydi.
type node struct {
	ID     *string  `json:"_id"`
	Name   *string  `json:"name"`
	Host   *string  `json:"host"`
	RName  *string  `json:"rname"`
	OSDesc *string  `json:"osdesc"`
	Conn   *float64 `json:"conn"`
	Agct   *float64 `json:"agct"` // agent ulangan vaqt (MeshCentral soati, ms)
	Pwr    *float64 `json:"pwr"`
}

// MapNodes map-nodes.ts mapNodesResponse: boshqa domain’dagi node’lar tashlanadi, buzilgan javob invalid_upstream_message.
func MapNodes(msg json.RawMessage, scope SiteScope) ([]DeviceSnapshot, error) {
	var parsed struct {
		Nodes map[string][]node `json:"nodes"`
	}
	invalid := func() error { return newError(CodeInvalidMessage, "Malformed nodes response") }
	if err := json.Unmarshal(msg, &parsed); err != nil || parsed.Nodes == nil {
		return nil, invalid()
	}
	groups := make([]string, 0, len(parsed.Nodes))
	for g, nodes := range parsed.Nodes {
		if nodes == nil {
			return nil, invalid()
		}
		for _, n := range nodes {
			if n.ID == nil || n.Name == nil {
				return nil, invalid()
			}
		}
		groups = append(groups, g)
	}
	// JS obyekti kalitlarini qo‘shilish tartibida beradi; Go xaritasida tartib yo‘q, shuning uchun JSON tartibi tiklanadi.
	order := keyOrder(msg)
	slices.SortStableFunc(groups, func(a, b string) int { return order[a] - order[b] })
	snapshots := []DeviceSnapshot{}
	for _, group := range groups {
		for _, n := range parsed.Nodes[group] {
			up, err := ParseNodeID(*n.ID, scope)
			if CodeOf(err) == CodeScopeDenied {
				continue
			}
			if err != nil {
				return nil, err
			}
			snapshots = append(snapshots, DeviceSnapshot{Upstream: up, Name: *n.Name, Hostname: n.Host, ComputerName: n.RName,
				MeshGroupID: group, OSDescription: n.OSDesc, AgentOnline: isAgentOnline(n.Conn), AgentConnectedAt: n.Agct, PowerState: toPowerState(n.Pwr)})
		}
	}
	return snapshots, nil
}

// keyOrder `nodes` obyekti kalitlarining javobdagi o‘rni.
func keyOrder(msg json.RawMessage) map[string]int {
	var outer map[string]json.RawMessage
	json.Unmarshal(msg, &outer)
	dec := json.NewDecoder(strings.NewReader(string(outer["nodes"])))
	order := map[string]int{}
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return order
	}
	for i := 0; dec.More(); i++ {
		t, err := dec.Token()
		if err != nil {
			return order
		}
		if k, ok := t.(string); ok {
			order[k] = i
		}
		var skip json.RawMessage
		if dec.Decode(&skip) != nil {
			return order
		}
	}
	return order
}

var lifecycle = map[string]string{"addnode": "device.added", "changenode": "device.changed", "removenode": "device.removed"}

// ParseDeviceEvent map-events.ts: addnode/changenode’da nodeid event.node._id da, removenode/nodeconnect’da event.nodeid da.
// Noma’lum yoki buzilgan xabar ok=false: ulanish uzilmaydi.
func ParseDeviceEvent(msg json.RawMessage, scope SiteScope) (DeviceEvent, bool) {
	var parsed struct {
		Action *string `json:"action"`
		Event  *struct {
			Action *string `json:"action"`
			NodeID *string `json:"nodeid"`
			Node   *struct {
				ID *string `json:"_id"`
			} `json:"node"`
			Conn *float64 `json:"conn"`
			Pwr  *float64 `json:"pwr"`
		} `json:"event"`
	}
	if json.Unmarshal(msg, &parsed) != nil || parsed.Action == nil || *parsed.Action != "event" || parsed.Event == nil || parsed.Event.Action == nil {
		return DeviceEvent{}, false
	}
	e := parsed.Event
	if e.Node != nil && e.Node.ID == nil {
		return DeviceEvent{}, false
	}
	var raw *string
	if e.NodeID != nil {
		raw = e.NodeID
	} else if e.Node != nil {
		raw = e.Node.ID
	}
	if raw == nil {
		return DeviceEvent{}, false
	}
	up, err := ParseNodeID(*raw, scope)
	if err != nil {
		return DeviceEvent{}, false
	}
	if *e.Action == "nodeconnect" {
		return DeviceEvent{Type: "device.connectivity", Upstream: up, AgentOnline: isAgentOnline(e.Conn), PowerState: toPowerState(e.Pwr)}, true
	}
	if t, ok := lifecycle[*e.Action]; ok {
		return DeviceEvent{Type: t, Upstream: up}, true
	}
	return DeviceEvent{}, false
}
