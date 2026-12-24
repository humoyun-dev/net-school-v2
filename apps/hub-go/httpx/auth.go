package httpx

import (
	"context"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/session"
)

// SessionToken Nest birinchi nomdosh cookie qiymatini oladi, qo‘shtirnoq va foiz kodlarini ochmaydi.
// WS yo‘llari Mux sessiyasidan o‘tmaydi (rad etishlari xom holat qatori), shuning uchun o‘zi o‘qiydi.
func SessionToken(headers http.Header) string {
	return sessionToken(headers)
}

func sessionToken(headers http.Header) string {
	return Cookie(headers, "__Host-ns_sid")
}

func Cookie(headers http.Header, cookie string) string {
	for _, line := range headers.Values("Cookie") {
		for part := range strings.SplitSeq(line, ";") {
			name, value, ok := strings.Cut(part, "=")
			if ok && strings.TrimSpace(name) == cookie {
				return strings.TrimSpace(value)
			}
		}
	}
	return ""
}

// authenticate Nest AuthGuard: tirik sessiya, o‘chirilmagan hisob va parol almashtirish talabi.
func authenticate(c *Ctx, allowDuringPasswordChange bool) bool {
	ctx, cancel := context.WithTimeout(c.R.Context(), 5*time.Second)
	defer cancel()
	s, err := session.LoadSession(ctx, c.DB, sessionToken(c.R.Header))
	switch {
	case err != nil:
		log.Printf("[%s] sessiya o‘qilmadi: %v", c.CorrelationID, err)
		Fail(c.W, c.R, "internal", "", "")
	case s == nil:
		Fail(c.W, c.R, "unauthenticated", "", "")
	case s.User.MustChangePassword && !allowDuringPasswordChange:
		Fail(c.W, c.R, "password_change_required", "", "")
	default:
		c.Actor, c.Session, c.SessionID = ActorOf(s), s, s.ID
		return true
	}
	return false
}

// ActorOf sessiyadan ruxsat tekshiruvi aktorini yig‘adi (AuthGuard va WS yo‘llari uchun bir xil).
func ActorOf(s *session.Session) *access.Actor {
	actor := &access.Actor{UserID: s.User.ID, OrganizationID: s.OrganizationID, RoomIDs: s.RoomIDs,
		Assignments: make([]access.Assignment, len(s.Assignments))}
	for i, a := range s.Assignments {
		actor.Assignments[i] = access.Assignment{Role: a.Role, OrganizationID: s.OrganizationID, SiteID: a.SiteID}
	}
	return actor
}
