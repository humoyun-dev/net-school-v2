package httpx

import (
	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
)

// Require Nest `Access.require`: so‘rov aktori uchun ruxsat tekshiradi. access paketi httpx’ni import qila olmaydi
// (Ctx.Actor access turi), shuning uchun ulash shu yerda.
func (c *Ctx) Require(action string, t access.Target, on audit.Target) error {
	return access.Require(c.R.Context(), c.DB, c.Actor, c.CorrelationID, action, t, on)
}
