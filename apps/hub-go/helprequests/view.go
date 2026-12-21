package helprequests

import (
	"context"
	"database/sql"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Request `HelpRequest` ko‘rinishi; maydon tartibi Nest `toHelpRequest` dagidek.
type Request struct {
	ID          string      `json:"id"`
	LessonID    string      `json:"lessonId"`
	DeviceID    string      `json:"deviceId"`
	RaisedAt    httpx.Time  `json:"raisedAt"`
	ClearedAt   *httpx.Time `json:"clearedAt"`
	ClearReason *string     `json:"clearReason"`
}

// OpenOfLesson darsning ochiq so‘rovlari (hodisalar snapshot’i), ko‘tarilish vaqti va id tartibida.
func OpenOfLesson(ctx context.Context, db *sql.DB, lessonID string) ([]Request, error) {
	rows, err := db.QueryContext(ctx, `SELECT id, lesson_id, device_id, raised_at, cleared_at, clear_reason FROM help_requests
		WHERE lesson_id = $1 AND cleared_at IS NULL ORDER BY raised_at, id`, lessonID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Request{}
	for rows.Next() {
		var r Request
		var raised, cleared sql.NullTime
		if err := rows.Scan(&r.ID, &r.LessonID, &r.DeviceID, &raised, &cleared, &r.ClearReason); err != nil {
			return nil, err
		}
		r.RaisedAt = httpx.Time(raised.Time)
		if cleared.Valid {
			t := httpx.Time(cleared.Time)
			r.ClearedAt = &t
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
