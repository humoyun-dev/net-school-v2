package devices

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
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
	// MeshAgents MeshAgent o‘rnatuvchisi manbai; nil bo‘lsa GET /device/mesh-agent ro‘yxatdan o‘tmaydi va old eshik uni NestJS’ga
	// uzatadi (MeshAgentSource).
	MeshAgents MeshAgentSource
}

// Routes devices.controller.ts, device-channel.controller.ts (mesh-binding/auto bundan mustasno — Task 15), helper.controller.ts
// va mesh-agent.controller.ts.
func Routes(d Deps) []httpx.Route {
	r := &Roster{DB: d.DB, Now: d.Now, Agents: d.Agents}
	admin := &Admin{DB: d.DB, Now: d.Now}
	p := &Presence{DB: d.DB, Now: d.Now, RecordingEnabled: d.RecordingEnabled, AgentOnline: d.AgentOnline}
	agents := NewMeshAgent(d.DB, d.Now, d.MeshAgents)
	roster := func(list func(context.Context, *access.Actor, string, string) ([]Device, error), param string) func(*httpx.Ctx) {
		return func(c *httpx.Ctx) {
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
	if d.MeshAgents != nil {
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
	}
	return routes
}
