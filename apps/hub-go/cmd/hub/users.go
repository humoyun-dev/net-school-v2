package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
)

// usersRoutes users.controller.ts: foydalanuvchilar va rollarni boshqarish.
func usersRoutes(users *identity.Users) []httpx.Route {
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/users", Handle: func(c *httpx.Ctx) {
			// shortcut: takroriy siteId (Express massiv beradi) bitta qiymat sifatida yaroqsiz UUID bo‘lib rad etiladi.
			var siteID *string
			if values, ok := c.R.URL.Query()["siteId"]; ok {
				joined := strings.Join(values, ",")
				siteID = &joined
			}
			ctx, cancel := work(c)
			defer cancel()
			list, err := users.List(ctx, c.Actor, c.CorrelationID, siteID)
			if err != nil {
				fail(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
				Users []identity.User `json:"users"`
			}{list})
		}},
		{Method: "POST", Pattern: "/api/v1/users", Handle: func(c *httpx.Ctx) {
			b, ok := readBody(c, "username", "displayName", "password", "roles")
			if !ok {
				invalid(c)
				return
			}
			var in identity.CreateUser
			var ok1, ok2, ok3 bool
			in.Username, ok1 = b.str("username")
			in.DisplayName, ok2 = b.str("displayName")
			in.Password, ok3 = b.text("password", 12, 256)
			// zod: trim() keyin min(1).max(100) tekshiriladi, saqlanadigan qiymat kesilgani.
			in.DisplayName = jsTrim(in.DisplayName)
			if n := utf8.RuneCountInString(in.DisplayName); !ok1 || !ok2 || !ok3 || !validUsername(in.Username) || n < 1 || n > 100 {
				invalid(c)
				return
			}
			var raws []body
			if json.Unmarshal(b["roles"], &raws) != nil || len(raws) < 1 || len(raws) > 10 {
				invalid(c)
				return
			}
			for _, raw := range raws {
				role, ok := roleInput(raw)
				if !ok {
					invalid(c)
					return
				}
				in.Roles = append(in.Roles, role)
			}
			ctx, cancel := work(c)
			defer cancel()
			user, err := users.Create(ctx, c.Actor, c.CorrelationID, in)
			if err != nil {
				fail(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusCreated, user)
		}},
		{Method: "PATCH", Pattern: "/api/v1/users/{userId}", Handle: func(c *httpx.Ctx) {
			b, ok := readBody(c, "disabled")
			disabled, ok2 := false, false
			if ok {
				disabled, ok2 = b.boolean("disabled")
			}
			if !ok || !ok2 {
				invalid(c)
				return
			}
			ctx, cancel := work(c)
			defer cancel()
			user, err := users.SetDisabled(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"), disabled)
			if err != nil {
				fail(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, user)
		}},
		{Method: "POST", Pattern: "/api/v1/users/{userId}/password-reset", Handle: func(c *httpx.Ctx) {
			// Nest @Header handler’dan oldin qo‘yiladi: xato javobida ham qoladi.
			c.W.Header().Set("Cache-Control", "no-store")
			ctx, cancel := work(c)
			defer cancel()
			password, err := users.ResetPassword(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"))
			if err != nil {
				fail(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusCreated, struct {
				Password string `json:"password"`
			}{password})
		}},
		{Method: "POST", Pattern: "/api/v1/users/{userId}/roles", Handle: func(c *httpx.Ctx) {
			b, ok := readBody(c, "role", "siteId")
			if !ok {
				invalid(c)
				return
			}
			role, ok := roleInput(b)
			if !ok {
				invalid(c)
				return
			}
			ctx, cancel := work(c)
			defer cancel()
			added, err := users.AddRole(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"), role)
			if err != nil {
				fail(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusCreated, added)
		}},
		{Method: "DELETE", Pattern: "/api/v1/users/{userId}/roles/{assignmentId}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := work(c)
			defer cancel()
			if err := users.RemoveRole(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"), c.R.PathValue("assignmentId")); err != nil {
				fail(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
	}
}
