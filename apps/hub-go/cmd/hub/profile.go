package main

import (
	"net/http"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Nest @Header('Cache-Control', 'no-store') faqat handler ishlaganda qo‘yiladi, 401 va 404 da yo‘q.
func profileHandler(c *httpx.Ctx) {
	c.W.Header().Set("Cache-Control", "no-store")
	httpx.SendJSON(c.W, c.R, http.StatusOK, c.Session.Profile())
}
