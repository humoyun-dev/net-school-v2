// Package gateway masofaviy sessiya shlyuzi (packages/session-gateway): bir martalik ticket → HttpOnly cookie, ruxsat
// ro‘yxatidagi HTTP/WS yo‘llarni upstream’ga uzatish va bekor qilish. MeshCentral ma’nosini bilmaydi: yo‘l va kadr qarorlarini
// UpstreamSession beradi (meshcentral.ViewerSession).
package gateway

import "context"

// RouteVerdict OK bo‘lsa UpstreamPath, aks holda Reason (audit/log uchun, 64 belgigacha).
type RouteVerdict struct {
	OK                   bool
	UpstreamPath, Reason string
}

// FrameVerdict OK bo‘lsa uzatiladigan Data, aks holda Reason.
type FrameVerdict struct {
	OK     bool
	Data   []byte
	Reason string
}

// FrameFilter bitta WS ulanishiga bog‘langan kadr filtri (holat yopilish ichida). Direction: "up" (brauzerdan) yoki "down".
type FrameFilter func(direction string, data []byte, binary bool) FrameVerdict

// WSVerdict RouteVerdict va shu ulanishning kadr filtri.
type WSVerdict struct {
	RouteVerdict
	Filter FrameFilter
}

// Target so‘rov nishonining xom (dekodlanmagan) yo‘li va so‘rov qismi (`?` siz). Qarorlar shu baytlar ustida qilinadi.
type Target struct{ Path, RawQuery string }

// UpstreamSession types.ts UpstreamViewerSession.
type UpstreamSession interface {
	EntryPath() string
	Attach(ctx context.Context, clientIP string) error
	RouteHTTP(method string, t Target) RouteVerdict
	RouteWS(t Target) WSVerdict
	RequestHeaders() (map[string]string, error)
	AbsorbSetCookie(values []string) error
	RewriteHTML(t Target, html string) (string, error)
	Revoke(ctx context.Context) error
}

// DesktopRequest domain AuthorizedDesktopRequest: server ruxsatini tekshirgan bitta node uchun sessiya. Mode: view|control.
type DesktopRequest struct {
	SessionID, ActorID, Mode     string
	InstanceID, DomainID, NodeID string
}

// Upstream types.ts ViewerUpstream.
type Upstream interface {
	Open(ctx context.Context, req DesktopRequest) (UpstreamSession, error)
}

// Event types.ts GatewayEvent. Type: ticket_rejected | route_denied | frame_dropped | upstream_error | session_closed.
type Event struct {
	Type, SessionID, Reason string
	Kind, Path              string // route_denied: http|ws va yo‘l
	Channel, Direction      string // frame_dropped
	Message                 string // upstream_error
}
