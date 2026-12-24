package identity

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/session"
)

// Deps identity yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti.
type Deps struct {
	DB  *sql.DB
	Now func() time.Time
	// TrustedProxies TRUSTED_PROXY_ADDRESSES: login cheklovi kaliti (httpx.PeerIP).
	TrustedProxies map[string]bool
}

// Routes kirish, chiqish, parol, joriy foydalanuvchi va /users yo‘llari (auth.controller.ts va users.controller.ts).
func Routes(d Deps) []httpx.Route {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	auth := NewAuth(d.DB, now)
	users := &Users{DB: d.DB, Now: d.Now}
	return []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/me", AllowDuringPasswordChange: true, Handle: profile},
		{Method: "POST", Pattern: "/api/v1/auth/login", Public: true, Handle: login(auth, d.TrustedProxies)},
		{Method: "POST", Pattern: "/api/v1/auth/logout", AllowDuringPasswordChange: true, Handle: logout(auth)},
		{Method: "POST", Pattern: "/api/v1/auth/password", AllowDuringPasswordChange: true, Handle: changePassword(auth)},
		{Method: "GET", Pattern: "/api/v1/users", Handle: listUsers(users)},
		{Method: "POST", Pattern: "/api/v1/users", Handle: createUser(users)},
		{Method: "PATCH", Pattern: "/api/v1/users/{userId}", Handle: updateUser(users)},
		{Method: "POST", Pattern: "/api/v1/users/{userId}/password-reset", Handle: resetPassword(users)},
		{Method: "POST", Pattern: "/api/v1/users/{userId}/roles", Handle: addRole(users)},
		{Method: "DELETE", Pattern: "/api/v1/users/{userId}/roles/{assignmentId}", Handle: removeRole(users)},
	}
}

// profile Nest @Header('Cache-Control', 'no-store') faqat handler ishlaganda qo‘yiladi, 401 va 404 da yo‘q.
func profile(c *httpx.Ctx) {
	c.W.Header().Set("Cache-Control", "no-store")
	httpx.SendJSON(c.W, c.R, http.StatusOK, c.Session.Profile())
}

func login(auth *Auth, trusted map[string]bool) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		b, ok := httpx.ReadBody(c, "username", "password")
		username, ok1 := b.Text("username", 1, 64)
		password, ok2 := b.Text("password", 1, 256)
		if !ok || !ok1 || !ok2 {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		cookies, user, err := auth.Login(ctx, username, password, httpx.Cookie(c.R.Header, browserCookieName), httpx.PeerIP(c.R, trusted), c.CorrelationID)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.Header()["Set-Cookie"] = cookies
		c.W.Header().Set("Cache-Control", "no-store")
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			User *session.UserSummary `json:"user"`
		}{user})
	}
}

func logout(auth *Auth) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		if err := auth.Logout(ctx, c.Actor.UserID, c.Actor.OrganizationID, c.SessionID, c.CorrelationID); err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.Header().Set("Set-Cookie", ClearedSessionCookie())
		c.W.WriteHeader(http.StatusNoContent)
	}
}

func changePassword(auth *Auth) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		b, ok := httpx.ReadBody(c, "currentPassword", "newPassword")
		current, ok1 := b.Text("currentPassword", 1, 256)
		next, ok2 := b.Text("newPassword", 12, 256)
		if !ok || !ok1 || !ok2 {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		cookie, err := auth.ChangePassword(ctx, c.Actor.UserID, c.SessionID, current, next, httpx.Cookie(c.R.Header, browserCookieName), c.CorrelationID)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.Header().Set("Set-Cookie", cookie)
		c.W.WriteHeader(http.StatusNoContent)
	}
}

func listUsers(users *Users) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		// shortcut: takroriy siteId (Express massiv beradi) bitta qiymat sifatida yaroqsiz UUID bo‘lib rad etiladi.
		var siteID *string
		if values, ok := httpx.ParseQuery(c.R.URL.RawQuery)["siteId"]; ok {
			joined := strings.Join(values, ",")
			siteID = &joined
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		list, err := users.List(ctx, c.Actor, c.CorrelationID, siteID)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Users []User `json:"users"`
		}{list})
	}
}

func createUser(users *Users) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		b, ok := httpx.ReadBody(c, "username", "displayName", "password", "roles")
		var in CreateUser
		var ok1, ok2, ok3 bool
		in.Username, ok1 = b.Str("username")
		in.DisplayName, ok2 = b.Str("displayName")
		in.Password, ok3 = b.Text("password", 12, 256)
		// zod: trim() keyin min(1).max(100) tekshiriladi, saqlanadigan qiymat kesilgani.
		in.DisplayName = httpx.JSTrim(in.DisplayName)
		n := utf8.RuneCountInString(in.DisplayName)
		var raws []httpx.Body
		if !ok || !ok1 || !ok2 || !ok3 || !validUsername(in.Username) || n < 1 || n > 100 ||
			json.Unmarshal(b["roles"], &raws) != nil || len(raws) < 1 || len(raws) > 10 {
			httpx.Respond(c, httpx.Validation)
			return
		}
		for _, raw := range raws {
			role, ok := roleInput(raw)
			if !ok {
				httpx.Respond(c, httpx.Validation)
				return
			}
			in.Roles = append(in.Roles, role)
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		user, err := users.Create(ctx, c.Actor, c.CorrelationID, in)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusCreated, user)
	}
}

func updateUser(users *Users) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		b, ok := httpx.ReadBody(c, "disabled")
		disabled, ok2 := b.Bool("disabled")
		if !ok || !ok2 {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		user, err := users.SetDisabled(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"), disabled)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, user)
	}
}

func resetPassword(users *Users) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		// Nest @Header handler’dan oldin qo‘yiladi: xato javobida ham qoladi.
		c.W.Header().Set("Cache-Control", "no-store")
		ctx, cancel := httpx.Work(c)
		defer cancel()
		password, err := users.ResetPassword(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusCreated, struct {
			Password string `json:"password"`
		}{password})
	}
}

func addRole(users *Users) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		b, ok := httpx.ReadBody(c, "role", "siteId")
		role, ok2 := roleInput(b)
		if !ok || !ok2 {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		added, err := users.AddRole(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"), role)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusCreated, added)
	}
}

func removeRole(users *Users) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		if err := users.RemoveRole(ctx, c.Actor, c.CorrelationID, c.R.PathValue("userId"), c.R.PathValue("assignmentId")); err != nil {
			httpx.Respond(c, err)
			return
		}
		c.W.WriteHeader(http.StatusNoContent)
	}
}
