package devices

import (
	"context"
	"database/sql"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Deps devices yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti.
type Deps struct {
	DB  *sql.DB
	Now func() time.Time
	// Agents MeshAgent holati manbai; nil bo‘lsa bog‘langan qurilma `unknown` (Roster.Agents).
	Agents func(ctx context.Context, siteID string) (map[string]bool, error)
}

// Routes devices.controller.ts dan hozircha faqat xona ro‘yxati.
func Routes(d Deps) []httpx.Route {
	r := &Roster{DB: d.DB, Now: d.Now, Agents: d.Agents}
	return []httpx.Route{{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/devices", Handle: func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		list, err := r.List(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Devices []Device `json:"devices"`
		}{list})
	}}}
}
