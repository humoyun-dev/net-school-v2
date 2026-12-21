package identity

import (
	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// validUsername `usernameSchema`: /^[a-z0-9][a-z0-9._-]{2,63}$/i. Unicode katlanishi (Kelvin, uzun s) o‘tmasligi uchun qo‘lda tekshiriladi.
func validUsername(s string) bool {
	if len(s) < 3 || len(s) > 64 {
		return false
	}
	for i := range len(s) {
		c := s[i] | 0x20
		letterOrDigit := c >= 'a' && c <= 'z' || s[i] >= '0' && s[i] <= '9'
		if !letterOrDigit && (i == 0 || s[i] != '.' && s[i] != '_' && s[i] != '-') {
			return false
		}
	}
	return true
}

// roleInput `roleInputSchema`: {role, siteId} qat’iy obyekt; school_admin’dan boshqa rol sayt talab qiladi.
func roleInput(o httpx.Body) (RoleInput, bool) {
	var in RoleInput
	var ok bool
	if !o.Exactly([]string{"role", "siteId"}) {
		return in, false
	}
	if in.Role, ok = o.Str("role"); !ok || !access.IsRole(in.Role) {
		return in, false
	}
	if string(o["siteId"]) != "null" {
		id, ok := o.Str("siteId")
		if !ok || !httpx.StrictUUID(id) {
			return in, false
		}
		in.SiteID = &id
	}
	return in, in.Role == access.RoleSchoolAdmin || in.SiteID != nil
}
