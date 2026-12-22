package devices

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"regexp"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

// Deps devices yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti.
type Deps struct {
	DB  *sql.DB
	Now func() time.Time
	// Agents MeshAgent holati manbai; nil bo‘lsa bog‘langan qurilma `unknown` (Roster.Agents).
	Agents func(ctx context.Context, siteID string) (map[string]bool, error)
	// AgentOnline helper lock-state uchun bitta qurilmaning MeshAgent holati (Presence.AgentOnline); nil — `null`.
	AgentOnline func(ctx context.Context, deviceID string) *bool
	// RecordingEnabled RECORDINGS_ENABLED=true: heartbeat ko‘rinadigan yozuvchiga ruxsat (lease) beradi.
	RecordingEnabled bool
	// MeshAgents MeshAgent o‘rnatuvchisi manbai; nil — MeshCentral sozlanmagan (409 capability_unavailable).
	MeshAgents MeshAgentSource
	// Mesh MeshCentral Port’i (mesh-binding yo‘llari, Agents va AgentOnline standartlari); nil — MeshCentral sozlanmagan.
	Mesh *remotesessions.Mesh
}

// Routes devices.controller.ts, device-channel.controller.ts, helper.controller.ts, mesh-agent.controller.ts va
// mesh-binding.controller.ts.
func Routes(d Deps) []httpx.Route {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	if d.Agents == nil && d.Mesh != nil && d.Mesh.Factory != nil {
		d.Agents = func(ctx context.Context, siteID string) (map[string]bool, error) {
			return Agents(ctx, d.DB, d.Mesh, siteID)
		}
	}
	if d.AgentOnline == nil && d.Mesh != nil && d.Mesh.Factory != nil {
		d.AgentOnline = (&AgentStatus{DB: d.DB, Now: now, Mesh: d.Mesh}).Online
	}
	r := &Roster{DB: d.DB, Now: d.Now, Agents: d.Agents}
	admin := &Admin{DB: d.DB, Now: d.Now}
	mesh := &MeshBinding{DB: d.DB, Now: d.Now, Mesh: d.Mesh, admin: admin}
	p := &Presence{DB: d.DB, Now: d.Now, RecordingEnabled: d.RecordingEnabled, AgentOnline: d.AgentOnline}
	agents := NewMeshAgent(d.DB, d.Now, d.MeshAgents)
	roster := func(list func(context.Context, *access.Actor, string, string) ([]Device, error), param string) func(*httpx.Ctx) {
		return func(c *httpx.Ctx) {
			httpx.Stretch(c.W, httpx.MeshWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			devices, err := list(ctx, c.Actor, c.CorrelationID, c.R.PathValue(param))
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
				Devices []Device `json:"devices"`
			}{devices})
		}
	}
	routes := []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/devices", Handle: roster(r.List, "roomId")},
		{Method: "GET", Pattern: "/api/v1/sites/{siteId}/devices", Handle: roster(r.ListSite, "siteId")},
		{Method: "PUT", Pattern: "/api/v1/devices/{deviceId}/room", Handle: func(c *httpx.Ctx) {
			// assignRoomRequestSchema: `{ roomId: uuid | null }`, qat’iy.
			b, ok := httpx.ReadBody(c, "roomId")
			var roomID *string
			if ok && string(b["roomId"]) != "null" {
				room, ok2 := b.Str("roomId")
				ok = ok2 && httpx.StrictUUID(room)
				roomID = &room
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			device, err := admin.AssignRoom(ctx, c.Actor, c.CorrelationID, c.R.PathValue("deviceId"), roomID)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, device)
		}},
		{Method: "DELETE", Pattern: "/api/v1/devices/{deviceId}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := admin.Retire(ctx, c.Actor, c.CorrelationID, c.R.PathValue("deviceId")); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "POST", Pattern: "/api/v1/device/heartbeat", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			// heartbeatRequestSchema: `z.strictObject({})`.
			if b, ok := httpx.ReadBody(c); !ok || len(b) != 0 {
				httpx.Respond(c, httpx.Validation)
				return
			}
			recording := httpx.ParseQuery(c.R.URL.RawQuery)["recording"]
			ctx, cancel := httpx.Work(c)
			defer cancel()
			beat, err := p.Heartbeat(ctx, device, len(recording) == 1 && recording[0] == "visible-lesson")
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, beat)
		}},
		{Method: "PUT", Pattern: "/api/v1/device/capabilities", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			var raw json.RawMessage
			var report *jsonord.Obj
			if ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &raw) == nil; ok {
				report, ok = ParseReport(raw)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := p.ReportCapabilities(ctx, device, report, c.CorrelationID); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "PUT", Pattern: "/api/v1/device/helper/status", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			var raw json.RawMessage
			var status *jsonord.Obj
			if ok = httpx.DecodeBody(c.R, httpx.BodyLimit, &raw) == nil; ok {
				status, ok = ParseHelperStatus(raw)
			}
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := p.ReportHelperStatus(ctx, device, status); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		{Method: "GET", Pattern: "/api/v1/device/helper/lock-state", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateHelper()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			state, err := p.LockStateOf(ctx, device)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, state)
		}},
	}
	routes = append(routes, meshRoutes(mesh)...)
	routes = append(routes, httpx.Route{Method: "GET", Pattern: "/api/v1/device/mesh-agent", Device: true, Handle: func(c *httpx.Ctx) {
		device, ok := c.AuthenticateDevice()
		if !ok {
			return
		}
		// `z.object({ arch: z.enum(['x64', 'arm64']) })` Express so‘rov obyektida: takroriy kalit massiv bo‘ladi.
		arch := httpx.ParseQuery(c.R.URL.RawQuery)["arch"]
		if len(arch) != 1 || arch[0] != "x64" && arch[0] != "arm64" {
			httpx.Respond(c, httpx.Validation)
			return
		}
		agents.Download(c, device, arch[0])
	}})
	return routes
}

var meshNodeIDPattern = regexp.MustCompile(`^[A-Za-z0-9@$_-]{1,128}$`)
var meshDomainPattern = regexp.MustCompile(`^[a-z0-9_-]{0,64}$`)

// meshRoutes mesh-binding.controller.ts va device-channel.controller.ts `mesh-binding/auto`.
func meshRoutes(m *MeshBinding) []httpx.Route {
	send := func(c *httpx.Ctx, v any, err error) {
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, v)
	}
	return []httpx.Route{
		{Method: "PUT", Pattern: "/api/v1/sites/{siteId}/mesh-domain", Handle: func(c *httpx.Ctx) {
			// meshDomainRequestSchema: strictObject({ meshDomainId: /^[a-z0-9_-]{0,64}$/ }); '' — default domain.
			b, ok := httpx.ReadBody(c, "meshDomainId")
			domain, valid := b.Str("meshDomainId")
			if !ok || !valid || !meshDomainPattern.MatchString(domain) {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			site, err := m.ConfigureDomain(ctx, c.Actor, c.CorrelationID, c.R.PathValue("siteId"), domain)
			send(c, site, err)
		}},
		{Method: "GET", Pattern: "/api/v1/sites/{siteId}/mesh-nodes", Handle: func(c *httpx.Ctx) {
			httpx.Stretch(c.W, httpx.MeshWindow)
			nodes, err := m.Nodes(c.R.Context(), c.Actor, c.CorrelationID, c.R.PathValue("siteId"))
			send(c, struct {
				Nodes []MeshNode `json:"nodes"`
			}{nodes}, err)
		}},
		{Method: "PUT", Pattern: "/api/v1/devices/{deviceId}/mesh-binding", Handle: func(c *httpx.Ctx) {
			// meshBindingRequestSchema: strictObject({ meshNodeId: /^[A-Za-z0-9@$_-]{1,128}$/ }).
			b, ok := httpx.ReadBody(c, "meshNodeId")
			node, valid := b.Str("meshNodeId")
			if !ok || !valid || !meshNodeIDPattern.MatchString(node) {
				httpx.Respond(c, httpx.Validation)
				return
			}
			httpx.Stretch(c.W, httpx.MeshWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			device, err := m.Bind(ctx, c.Actor, c.CorrelationID, c.R.PathValue("deviceId"), node)
			send(c, device, err)
		}},
		{Method: "DELETE", Pattern: "/api/v1/devices/{deviceId}/mesh-binding", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := m.Unbind(ctx, c.Actor, c.CorrelationID, c.R.PathValue("deviceId")); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		// Setup PC o‘zini MeshAgent node’iga bog‘laydi (admin «Bog‘lash» bosmaydi).
		{Method: "POST", Pattern: "/api/v1/device/mesh-binding/auto", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			httpx.Stretch(c.W, httpx.MeshWindow)
			ctx, cancel := httpx.Work(c)
			defer cancel()
			node, err := m.AutoBind(ctx, device, c.CorrelationID)
			send(c, struct {
				MeshNodeID string `json:"meshNodeId"`
			}{node}, err)
		}},
	}
}
