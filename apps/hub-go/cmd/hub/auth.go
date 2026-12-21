package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
)

// work mijoz uzilsa ham ish tugaydi (Nest so‘rovni to‘xtatmaydi): aks holda uzib yuborilgan login urinishi hisoblagichga tushmay qolardi.
func work(c *httpx.Ctx) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(c.R.Context()), 30*time.Second)
}

// fail xizmat xatolarini Nest ErrorFilter konvertiga aylantiradi; boshqa xato 500 va serverda logga tushadi.
func fail(c *httpx.Ctx, err error) {
	var conflict *identity.ConflictError
	switch {
	case errors.Is(err, access.ErrDenied):
		httpx.Fail(c.W, c.R, "scope_denied", "", "")
	case errors.Is(err, identity.ErrUnauthenticated), errors.Is(err, access.ErrUnauthenticated):
		httpx.Fail(c.W, c.R, "unauthenticated", "", "")
	case errors.Is(err, identity.ErrRateLimited):
		httpx.Fail(c.W, c.R, "rate_limited", "", "")
	case errors.As(err, &conflict):
		httpx.Fail(c.W, c.R, "conflict", conflict.Message, conflict.Reason)
	default:
		log.Printf("[%s] %s %s: %v", c.CorrelationID, c.R.Method, c.R.URL.Path, err)
		httpx.Fail(c.W, c.R, "internal", "", "")
	}
}

func invalid(c *httpx.Ctx) { httpx.Fail(c.W, c.R, "validation_failed", "", "") }

// peerIP Go hub oldingi eshik: mijoz manzili soket manzili (X-Forwarded-For e’tiborga olinmaydi).
func peerIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

func loginHandler(auth *identity.Auth) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		b, ok := readBody(c, "username", "password")
		if !ok {
			invalid(c)
			return
		}
		username, ok1 := b.text("username", 1, 64)
		password, ok2 := b.text("password", 1, 256)
		if !ok1 || !ok2 {
			invalid(c)
			return
		}
		ctx, cancel := work(c)
		defer cancel()
		token, user, err := auth.Login(ctx, username, password, peerIP(c.R), c.CorrelationID)
		if err != nil {
			fail(c, err)
			return
		}
		c.W.Header().Set("Set-Cookie", identity.SessionCookie(token))
		c.W.Header().Set("Cache-Control", "no-store")
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			User *identity.UserSummary `json:"user"`
		}{user})
	}
}

func logoutHandler(auth *identity.Auth) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := work(c)
		defer cancel()
		if err := auth.Logout(ctx, c.Actor.UserID, c.Actor.OrganizationID, c.SessionID, c.CorrelationID); err != nil {
			fail(c, err)
			return
		}
		c.W.Header().Set("Set-Cookie", identity.ClearedSessionCookie())
		c.W.WriteHeader(http.StatusNoContent)
	}
}

func passwordHandler(auth *identity.Auth) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		b, ok := readBody(c, "currentPassword", "newPassword")
		if !ok {
			invalid(c)
			return
		}
		current, ok1 := b.text("currentPassword", 1, 256)
		next, ok2 := b.text("newPassword", 12, 256)
		if !ok1 || !ok2 {
			invalid(c)
			return
		}
		ctx, cancel := work(c)
		defer cancel()
		if err := auth.ChangePassword(ctx, c.Actor.UserID, c.SessionID, current, next, c.CorrelationID); err != nil {
			fail(c, err)
			return
		}
		c.W.WriteHeader(http.StatusNoContent)
	}
}
