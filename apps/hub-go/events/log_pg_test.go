package events

import (
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

func TestAppendAndEnqueue(t *testing.T) {
	c := testdb.NewClassroom(t)
	at := time.Date(2026, 12, 1, 9, 15, 0, 123_000_000, time.UTC)
	tx, err := c.DB.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	lesson := c.Lesson(t, c.Room, c.Teacher, at)
	if err := Append(t.Context(), tx, Event{OrganizationID: c.Org, SiteID: c.Site, RoomID: c.Room, LessonID: &lesson,
		Type: "lesson.started", Data: map[string]any{"teacherUserId": c.Teacher, "deviceIds": []string{}}}, at); err != nil {
		t.Fatal(err)
	}
	if err := Enqueue(t.Context(), tx, c.Org, "notify.rooms", map[string]any{"roomIds": []string{c.Room}}, at); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var n int
	c.DB.QueryRow(`SELECT count(*) FROM events WHERE room_id = $1 AND lesson_id = $2 AND type = 'lesson.started' AND at = $3
		AND data = jsonb_build_object('teacherUserId', $4::text, 'deviceIds', '[]'::jsonb)`, c.Room, lesson, at, c.Teacher).Scan(&n)
	if n != 1 {
		t.Fatalf("voqea: %d", n)
	}
	c.DB.QueryRow(`SELECT count(*) FROM outbox WHERE organization_id = $1 AND topic = 'notify.rooms' AND created_at = $2 AND next_attempt_at = $2
		AND attempts = 0 AND processed_at IS NULL AND payload = jsonb_build_object('roomIds', jsonb_build_array($3::text))`, c.Org, at, c.Room).Scan(&n)
	if n != 1 {
		t.Fatalf("outbox: %d", n)
	}
}
