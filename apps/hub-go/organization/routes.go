package organization

import (
	"database/sql"
	"net/http"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Deps organization yo‘llari uchun bog‘liqliklar.
type Deps struct{ DB *sql.DB }

// Routes sites.controller.ts va rooms.controller.ts (xonadagi qurilmalar `devices` paketida).
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB}
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/sites", Handle: listSites(s)},
		{Method: "POST", Pattern: "/api/v1/sites", Handle: createSite(s)},
		{Method: "PATCH", Pattern: "/api/v1/sites/{siteId}", Handle: renameSite(s)},
		{Method: "GET", Pattern: "/api/v1/sites/{siteId}/rooms", Handle: listRooms(s)},
		{Method: "POST", Pattern: "/api/v1/sites/{siteId}/rooms", Handle: createRoom(s)},
		{Method: "PATCH", Pattern: "/api/v1/rooms/{roomId}", Handle: updateRoom(s)},
		{Method: "GET", Pattern: "/api/v1/rooms/{roomId}/teachers", Handle: listTeachers(s)},
		{Method: "PUT", Pattern: "/api/v1/rooms/{roomId}/teachers/{userId}", Handle: setTeacher(s, true)},
		{Method: "DELETE", Pattern: "/api/v1/rooms/{roomId}/teachers/{userId}", Handle: setTeacher(s, false)},
	}
}

// nameBody `z.strictObject({ name: z.string().trim().min(1).max(100) })`: kesilgan qiymat tekshiriladi va saqlanadi.
func nameBody(c *httpx.Ctx) (string, bool) {
	b, ok := httpx.ReadBody(c, "name")
	name, ok2 := b.Str("name")
	name = httpx.JSTrim(name)
	n := utf8.RuneCountInString(name)
	return name, ok && ok2 && n >= 1 && n <= 100
}

func listSites(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		sites, err := s.ListSites(ctx, c.Actor)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Sites []Site `json:"sites"`
		}{sites})
	}
}

func createSite(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		name, ok := nameBody(c)
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		site, err := s.CreateSite(ctx, c.Actor, c.CorrelationID, name)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusCreated, site)
	}
}

func renameSite(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		name, ok := nameBody(c)
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		site, err := s.RenameSite(ctx, c.Actor, c.CorrelationID, c.R.PathValue("siteId"), name)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, site)
	}
}

func listRooms(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		rooms, err := s.ListRooms(ctx, c.Actor, c.CorrelationID, c.R.PathValue("siteId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Rooms []Room `json:"rooms"`
		}{rooms})
	}
}

func createRoom(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		name, ok := nameBody(c)
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		room, err := s.CreateRoom(ctx, c.Actor, c.CorrelationID, c.R.PathValue("siteId"), name)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusCreated, room)
	}
}

func updateRoom(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		name, ok := nameBody(c)
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		room, err := s.UpdateRoom(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"), name)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, room)
	}
}

func listTeachers(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		teachers, err := s.ListTeachers(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Teachers []Teacher `json:"teachers"`
		}{teachers})
	}
}

func setTeacher(s *Service, assigned bool) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		if err := s.SetTeacher(ctx, c.Actor, c.CorrelationID, c.R.PathValue("roomId"), c.R.PathValue("userId"), assigned); err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.WriteHeader(http.StatusNoContent)
	}
}
