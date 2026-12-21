// Package lessons darslar va dars-tugashi qayta yuklashi (apps/api/src/modules/lessons).
package lessons

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/helprequests"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
	"github.com/lib/pq"
)

const (
	defaultDurationMinutes = 90
	timeoutRestartWindow   = 5 * time.Minute
)

// Lesson contracts `Lesson`; maydon tartibi Nest `#view` dagidek (ETag shunga bog‘liq).
type Lesson struct {
	ID             string      `json:"id"`
	SiteID         string      `json:"siteId"`
	RoomID         string      `json:"roomId"`
	TeacherUserID  string      `json:"teacherUserId"`
	Title          *string     `json:"title"`
	Status         string      `json:"status"`
	StartedAt      httpx.Time  `json:"startedAt"`
	ScheduledEndAt httpx.Time  `json:"scheduledEndAt"`
	EndedAt        *httpx.Time `json:"endedAt"`
	EndReason      *string     `json:"endReason"`
	DeviceIDs      []string    `json:"deviceIds"`
}

// StartInput `startLessonRequestSchema` natijasi: faqat kelgan maydonlar (idempotency hash’i shuni oladi).
type StartInput struct {
	Title               *string
	RecordingAuthorized *bool
	DurationMinutes     *int
}

func (in StartInput) request() map[string]any {
	out := map[string]any{}
	if in.Title != nil {
		out["title"] = *in.Title
	}
	if in.RecordingAuthorized != nil {
		out["recordingAuthorized"] = *in.RecordingAuthorized
	}
	if in.DurationMinutes != nil {
		out["durationMinutes"] = float64(*in.DurationMinutes)
	}
	return out
}

// Service lessons.service.ts. Now nil bo‘lsa soat vaqti (millisekundgacha kesiladi, Date kabi).
// RecordingEnabled: RECORDINGS_ENABLED=true (config.recordings.captureEnabled).
// Outbox.kick() o‘rnida outbox’ga yozuv triggeri ishchini commit’dan keyin uyg‘otadi (0046_message_notify.sql).
type Service struct {
	DB               *sql.DB
	Now              func() time.Time
	RecordingEnabled bool
	// Hook faqat sinovlar uchun: tranzaksiya ochiq turgan nuqtalarda ("lesson-inserted", "lesson-ended") chaqiriladi,
	// poyga holatini ushlab turish uchun.
	Hook func(point string)
}

func (s *Service) hook(point string) {
	if s.Hook != nil {
		s.Hook(point)
	}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// queryer *sql.DB va *sql.Tx uchun umumiy.
type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

type lessonRow struct {
	id, organizationID, siteID, roomID, teacherUserID string
	recordingAuthorized                               bool
	title                                             *string
	status                                            string
	startedAt, scheduledEndAt                         time.Time
	endedAt                                           *time.Time
	endReason, endedBy, showID                        *string
}

const lessonColumns = `id, organization_id, site_id, room_id, teacher_user_id, recording_authorized, title, status, started_at, scheduled_end_at, ended_at, end_reason, ended_by, show_id`

type rowScanner interface{ Scan(...any) error }

func scanLesson(r rowScanner) (*lessonRow, error) {
	var l lessonRow
	var ended sql.NullTime
	var title, reason, by, show sql.NullString
	if err := r.Scan(&l.id, &l.organizationID, &l.siteID, &l.roomID, &l.teacherUserID, &l.recordingAuthorized, &title, &l.status,
		&l.startedAt, &l.scheduledEndAt, &ended, &reason, &by, &show); err != nil {
		return nil, err
	}
	if ended.Valid {
		l.endedAt = &ended.Time
	}
	l.title, l.endReason, l.endedBy, l.showID = nullable(title), nullable(reason), nullable(by), nullable(show)
	return &l, nil
}

func nullable(s sql.NullString) *string {
	if !s.Valid {
		return nil
	}
	return &s.String
}

// view Nest `view`: dars a’zolari (bo‘shatilganlari ham) tartiblangan.
func (s *Service) view(ctx context.Context, q queryer, l *lessonRow) (*Lesson, error) {
	rows, err := q.QueryContext(ctx, `SELECT device_id FROM lesson_devices WHERE lesson_id = $1`, l.id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return viewOf(l, ids), rows.Err()
}

func viewOf(l *lessonRow, deviceIDs []string) *Lesson {
	out := &Lesson{ID: l.id, SiteID: l.siteID, RoomID: l.roomID, TeacherUserID: l.teacherUserID, Title: l.title, Status: l.status,
		StartedAt: httpx.Time(l.startedAt), ScheduledEndAt: httpx.Time(l.scheduledEndAt), EndReason: l.endReason,
		DeviceIDs: nonNil(slices.Sorted(slices.Values(deviceIDs)))}
	if l.endedAt != nil {
		at := httpx.Time(*l.endedAt)
		out.EndedAt = &at
	}
	return out
}

type roomRow struct{ id, organizationID, siteID string }

// room Nest `rooms` qidiruvi: topilmagan, yaroqsiz yoki begona xona uchun action bo‘yicha deny, so‘ng ruxsat tekshiruvi.
func (s *Service) room(ctx context.Context, a *access.Actor, corr, roomID, action string) (*roomRow, error) {
	on := audit.Target{TargetType: "room", TargetID: roomID}
	var r roomRow
	if httpx.IsUUID(roomID) {
		err := s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id FROM rooms WHERE id = $1 AND organization_id = $2`, roomID, a.OrganizationID).
			Scan(&r.id, &r.organizationID, &r.siteID)
		if err == nil {
			on.TargetID = r.id
			return &r, access.Require(ctx, s.DB, a, corr, action, access.Target{OrganizationID: r.organizationID, SiteID: &r.siteID, RoomID: r.id}, on)
		}
		if err != sql.ErrNoRows {
			return nil, err
		}
	}
	return nil, access.Deny(ctx, s.DB, a, corr, action, on, nil)
}

// find Nest `#find`: begona va noma’lum dars bir xil rad etiladi.
func (s *Service) find(ctx context.Context, a *access.Actor, corr, lessonID, action string) (*lessonRow, error) {
	if httpx.IsUUID(lessonID) {
		l, err := scanLesson(s.DB.QueryRowContext(ctx, `SELECT `+lessonColumns+` FROM lessons WHERE id = $1 AND organization_id = $2`, lessonID, a.OrganizationID))
		if err == nil {
			return l, nil
		}
		if err != sql.ErrNoRows {
			return nil, err
		}
	}
	return nil, access.Deny(ctx, s.DB, a, corr, action, audit.Target{TargetType: "lesson", TargetID: lessonID}, nil)
}

// requireOwner `lesson.end` / `lesson.restart`: dars egasi yoki admin.
func (s *Service) requireOwner(ctx context.Context, a *access.Actor, corr, action string, l *lessonRow) error {
	return access.Require(ctx, s.DB, a, corr, action,
		access.Target{OrganizationID: l.organizationID, SiteID: &l.siteID, RoomID: l.roomID, OwnerUserID: l.teacherUserID},
		audit.Target{TargetType: "lesson", TargetID: l.id})
}

func (s *Service) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Service) audit(ctx context.Context, tx *sql.Tx, l *lessonRow, actor *string, action, corr string, details map[string]any) error {
	org, site := l.organizationID, l.siteID
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, ActorUserID: actor, Action: action,
		TargetType: "lesson", TargetID: l.id, Result: "succeeded", Details: details}, corr)
}

func (s *Service) notify(ctx context.Context, tx *sql.Tx, l *lessonRow, deviceIDs []string, at time.Time) error {
	if err := events.Enqueue(ctx, tx, l.organizationID, "notify.rooms", map[string]any{"roomIds": []string{l.roomID}}, at); err != nil {
		return err
	}
	if len(deviceIDs) > 0 {
		return events.Enqueue(ctx, tx, l.organizationID, "notify.devices", map[string]any{"deviceIds": deviceIDs}, at)
	}
	return nil
}

// Start POST /rooms/:roomId/lessons.
func (s *Service) Start(ctx context.Context, a *access.Actor, corr, roomID, key string, in StartInput) (int, json.RawMessage, error) {
	room, err := s.room(ctx, a, corr, roomID, "lesson.start")
	if err != nil {
		return 0, nil, err
	}
	return idempotency.Run(ctx, s.DB, a.UserID, "POST /rooms/"+room.id+"/lessons", key, in.request(), 201, func(tx *sql.Tx) (any, error) {
		now := s.now()
		if in.RecordingAuthorized != nil && *in.RecordingAuthorized && !s.RecordingEnabled {
			return nil, &httpx.APIError{Code: "capability_unavailable", Message: "Recording is disabled"}
		}
		minutes := defaultDurationMinutes
		if in.DurationMinutes != nil {
			minutes = *in.DurationMinutes
		}
		lesson, err := scanLesson(tx.QueryRowContext(ctx, `INSERT INTO lessons (organization_id, site_id, room_id, teacher_user_id, recording_authorized, title, started_at, scheduled_end_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING `+lessonColumns,
			room.organizationID, room.siteID, room.id, a.UserID, in.RecordingAuthorized != nil && *in.RecordingAuthorized, in.Title, now, now.Add(time.Duration(minutes)*time.Minute)))
		if pgerr.IsUnique(err) {
			return nil, &httpx.APIError{Code: "conflict", Message: "Room already has an active lesson"}
		}
		if err != nil {
			return nil, err
		}
		s.hook("lesson-inserted")
		inRoom, err := stringColumn(ctx, tx, `SELECT id FROM devices WHERE room_id = $1 AND retired_at IS NULL`, room.id)
		if err != nil {
			return nil, err
		}
		// Boshqa faol darsdagi qurilma (masalan dars davomida ko‘chirilgan) o‘tkazib yuboriladi.
		joined, err := stringColumn(ctx, tx, `INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id, joined_at)
			SELECT $1, d, $3, $4, $5 FROM unnest($2::uuid[]) d ON CONFLICT DO NOTHING RETURNING device_id`,
			lesson.id, pq.Array(inRoom), room.organizationID, room.siteID, now)
		if err != nil {
			return nil, err
		}
		slices.Sort(joined)
		// Dars paytida kompyuter o‘z-o‘zidan qayta yuklanmasin.
		if err := cancelRestarts(ctx, tx, room.organizationID, room.id, inRoom, now); err != nil {
			return nil, err
		}
		if err := events.Append(ctx, tx, events.Event{OrganizationID: lesson.organizationID, SiteID: lesson.siteID, RoomID: lesson.roomID, LessonID: &lesson.id,
			Type: "lesson.started", Data: map[string]any{"teacherUserId": lesson.teacherUserID, "deviceIds": nonNil(joined)}}, now); err != nil {
			return nil, err
		}
		if err := s.notify(ctx, tx, lesson, joined, now); err != nil {
			return nil, err
		}
		if err := s.audit(ctx, tx, lesson, &a.UserID, "lesson.start", corr, map[string]any{"deviceCount": len(joined), "recordingAuthorized": lesson.recordingAuthorized}); err != nil {
			return nil, err
		}
		return viewOf(lesson, joined), nil
	})
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func stringColumn(ctx context.Context, q queryer, query string, args ...any) ([]string, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// Active GET /rooms/:roomId/lessons/active: faol dars yoki nil.
func (s *Service) Active(ctx context.Context, a *access.Actor, corr, roomID string) (*Lesson, error) {
	room, err := s.room(ctx, a, corr, roomID, "lesson.read")
	if err != nil {
		return nil, err
	}
	l, err := scanLesson(s.DB.QueryRowContext(ctx, `SELECT `+lessonColumns+` FROM lessons WHERE room_id = $1 AND status = 'active'`, room.id))
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return s.view(ctx, s.DB, l)
}

// Get GET /lessons/:lessonId.
func (s *Service) Get(ctx context.Context, a *access.Actor, corr, lessonID string) (*Lesson, error) {
	l, err := s.readable(ctx, a, corr, lessonID, "lesson.read")
	if err != nil {
		return nil, err
	}
	return s.view(ctx, s.DB, l)
}

// Readable Nest `readable` (`lesson.read` yoki `command.read`): dars topilmasa yoki ruxsat bo‘lmasa action bilan rad etiladi.
func (s *Service) Readable(ctx context.Context, a *access.Actor, corr, lessonID, action string) error {
	_, err := s.readable(ctx, a, corr, lessonID, action)
	return err
}

func (s *Service) readable(ctx context.Context, a *access.Actor, corr, lessonID, action string) (*lessonRow, error) {
	l, err := s.find(ctx, a, corr, lessonID, action)
	if err != nil {
		return nil, err
	}
	return l, access.Require(ctx, s.DB, a, corr, action, access.Target{OrganizationID: l.organizationID, SiteID: &l.siteID, RoomID: l.roomID},
		audit.Target{TargetType: "lesson", TargetID: l.id})
}

// End POST /lessons/:lessonId/end. restart nil bo‘lsa maydon yo‘q (idempotency hash’i `{}`).
func (s *Service) End(ctx context.Context, a *access.Actor, corr, lessonID, key string, restart *bool) (int, json.RawMessage, error) {
	l, err := s.find(ctx, a, corr, lessonID, "lesson.end")
	if err != nil {
		return 0, nil, err
	}
	if err := s.requireOwner(ctx, a, corr, "lesson.end", l); err != nil {
		return 0, nil, err
	}
	request := map[string]any{}
	if restart != nil {
		request["restart"] = *restart
		if *restart {
			if err := s.requireOwner(ctx, a, corr, "lesson.restart", l); err != nil {
				return 0, nil, err
			}
		}
	}
	reason := "admin"
	if a.UserID == l.teacherUserID {
		reason = "teacher"
	}
	return idempotency.Run(ctx, s.DB, a.UserID, "POST /lessons/"+l.id+"/end", key, request, 200, func(tx *sql.Tx) (any, error) {
		return s.EndLesson(ctx, tx, l.id, reason, &a.UserID, corr, restart != nil && *restart)
	})
}

// EndLesson bitta tranzaksiyada: dars yopiladi, qurilmalar bo‘shaydi, ochiq buyruq nishonlari, yordam so‘rovlari va masofaviy
// sessiyalar yopiladi. Texnik xizmat (muddat tugashi) ham shuni chaqiradi.
func (s *Service) EndLesson(ctx context.Context, tx *sql.Tx, lessonID, reason string, endedBy *string, corr string, restart bool) (*Lesson, error) {
	at := s.now()
	lesson, err := scanLesson(tx.QueryRowContext(ctx, `UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = $3, ended_by = $4
		WHERE id = $1 AND status = 'active' RETURNING `+lessonColumns, lessonID, at, reason, endedBy))
	if err == sql.ErrNoRows {
		return nil, &httpx.APIError{Code: "conflict", Message: "Lesson has already ended"}
	}
	if err != nil {
		return nil, err
	}
	s.hook("lesson-ended")
	released, err := stringColumn(ctx, tx, `UPDATE lesson_devices SET released_at = $2 WHERE lesson_id = $1 AND released_at IS NULL RETURNING device_id`, lesson.id, at)
	if err != nil {
		return nil, err
	}
	res, err := tx.ExecContext(ctx, `UPDATE command_targets SET status = 'cancelled', updated_at = $2, finished_at = $2
		WHERE command_id IN (SELECT id FROM commands WHERE lesson_id = $1) AND status IN ('pending', 'sent', 'acknowledged')`, lesson.id, at)
	if err != nil {
		return nil, err
	}
	cancelled, _ := res.RowsAffected()
	slices.Sort(released)
	// Xona voqeasidan oldin: qator lock’lari (yordam, sessiya) xona lock’idan oldin olinadi (closing.ts dagi lock tartibi).
	clearedHelp, err := helprequests.ClearOpen(ctx, tx, lesson.id, "lesson_ended", endedBy, at)
	if err != nil {
		return nil, err
	}
	// P2a: SFU sessiyasi alohida bekor qilinadi (spec §5).
	if lesson.showID != nil {
		if err := events.Enqueue(ctx, tx, lesson.organizationID, "media.close", map[string]any{"roomName": *lesson.showID}, at); err != nil {
			return nil, err
		}
	}
	if err := remotesessions.CloseByLesson(ctx, tx, lesson.id, "lesson_ended", at, endedBy, corr); err != nil {
		return nil, err
	}
	if err := helprequests.AnnounceCleared(ctx, tx, clearedHelp, at); err != nil {
		return nil, err
	}
	if err := events.Append(ctx, tx, events.Event{OrganizationID: lesson.organizationID, SiteID: lesson.siteID, RoomID: lesson.roomID, LessonID: &lesson.id,
		Type: "lesson.ended", Data: map[string]any{"reason": reason, "cancelledTargets": cancelled}}, at); err != nil {
		return nil, err
	}
	// Vaqt tugab yopilsa o‘qituvchiga qaror uchun 10 daqiqa beriladi; o‘zi tanlasa 1 daqiqa.
	// Kech topilgan dars (hub o‘chiq turgan) qayta yuklanmaydi: o‘sha paytda xonada boshqa dars bo‘lishi mumkin.
	var restartIn any
	delay := 0
	switch {
	case reason == "timeout" && s.now().Sub(lesson.scheduledEndAt) <= timeoutRestartWindow:
		delay = 10
	case reason != "timeout" && restart:
		delay = 1
	}
	if delay > 0 {
		restartIn = delay
		requestedBy := lesson.teacherUserID
		if endedBy != nil {
			requestedBy = *endedBy
		}
		if err := scheduleRestart(ctx, tx, lesson, released, s.now(), delay, requestedBy); err != nil {
			return nil, err
		}
	}
	if err := s.notify(ctx, tx, lesson, released, at); err != nil {
		return nil, err
	}
	if err := s.audit(ctx, tx, lesson, endedBy, "lesson.end", corr, map[string]any{"reason": reason, "cancelledTargets": cancelled, "restartInMinutes": restartIn}); err != nil {
		return nil, err
	}
	return s.view(ctx, tx, lesson)
}

// ActiveOfRoom xonaning faol darsi (ruxsatsiz, hodisalar snapshot’i uchun; chaqiruvchi xonaga ruxsatni tekshirgan) yoki nil.
func (s *Service) ActiveOfRoom(ctx context.Context, roomID string) (*Lesson, error) {
	l, err := scanLesson(s.DB.QueryRowContext(ctx, `SELECT `+lessonColumns+` FROM lessons WHERE room_id = $1 AND status = 'active'`, roomID))
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return s.view(ctx, s.DB, l)
}
