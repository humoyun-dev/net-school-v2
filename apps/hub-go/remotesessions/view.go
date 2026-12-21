package remotesessions

import (
	"context"
	"database/sql"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Lease control lease’ning mijozga ko‘rinadigan qismi (remote-sessions.service.ts toRemoteSession).
type Lease struct {
	Fencing   string     `json:"fencing"`
	ExpiresAt httpx.Time `json:"expiresAt"`
}

// Session `RemoteSession` ko‘rinishi; maydon tartibi Nest `toRemoteSession` dagidek.
type Session struct {
	ID          string      `json:"id"`
	LessonID    *string     `json:"lessonId"`
	DeviceID    string      `json:"deviceId"`
	ActorUserID string      `json:"actorUserId"`
	Mode        string      `json:"mode"`
	Status      string      `json:"status"`
	OpenedAt    httpx.Time  `json:"openedAt"`
	ExpiresAt   httpx.Time  `json:"expiresAt"`
	ClosedAt    *httpx.Time `json:"closedAt"`
	CloseReason *string     `json:"closeReason"`
	Lease       *Lease      `json:"lease"`
}

// OpenOfLesson darsning yopilmagan sessiyalari (hodisalar snapshot’i), ochilish vaqti va id tartibida.
func OpenOfLesson(ctx context.Context, db *sql.DB, lessonID string) ([]Session, error) {
	rows, err := db.QueryContext(ctx, `SELECT s.id, s.lesson_id, s.device_id, s.actor_user_id, s.mode, s.status, s.opened_at, s.expires_at,
			s.closed_at, s.close_reason, l.fencing::text, l.expires_at
		FROM remote_sessions s LEFT JOIN control_leases l ON l.session_id = s.id
		WHERE s.lesson_id = $1 AND s.status <> 'closed' ORDER BY s.opened_at, s.id`, lessonID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Session{}
	for rows.Next() {
		var s Session
		var opened, expires sql.NullTime
		var closed sql.NullTime
		var fencing sql.NullString
		var leaseExpires sql.NullTime
		if err := rows.Scan(&s.ID, &s.LessonID, &s.DeviceID, &s.ActorUserID, &s.Mode, &s.Status, &opened, &expires,
			&closed, &s.CloseReason, &fencing, &leaseExpires); err != nil {
			return nil, err
		}
		s.OpenedAt, s.ExpiresAt = httpx.Time(opened.Time), httpx.Time(expires.Time)
		if closed.Valid {
			t := httpx.Time(closed.Time)
			s.ClosedAt = &t
		}
		if fencing.Valid {
			s.Lease = &Lease{Fencing: fencing.String, ExpiresAt: httpx.Time(leaseExpires.Time)}
		}
		out = append(out, s)
	}
	return out, rows.Err()
}
