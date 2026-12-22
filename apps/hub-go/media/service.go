package media

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// staleAfter companion yurak urishi: bundan yangi bo‘lsa online (packages/domain presence.ts).
const staleAfter = 30 * time.Second

// ShowAccess contracts `ShowAccess`; maydon tartibi Nest `#access` dagidek.
type ShowAccess struct {
	Role  string `json:"role"`
	URL   string `json:"url"`
	Token string `json:"token"`
}

// ShowStatus contracts `WatchStatus`: mahalliy ko‘ruvchi holati (tokensiz).
type ShowStatus struct {
	LessonID string `json:"lessonId"`
	ShowID   string `json:"showId"`
}

// StartedShow contracts `StartedShow`: `{ ...access, showId }`.
type StartedShow struct {
	Role   string `json:"role"`
	URL    string `json:"url"`
	Token  string `json:"token"`
	ShowID string `json:"showId"`
}

// Service media.service.ts. Har ko‘rsatuvning o‘z xonasi (nomi — yangi id): qayta boshlash eskisi bilan aralashmaydi.
// Config nil bo‘lsa ekran uzatish o‘chiq (`capability_unavailable`). Now nil bo‘lsa soat vaqti.
type Service struct {
	DB           *sql.DB
	Now          func() time.Time
	Config       *Config
	Rooms        RoomService
	PublicOrigin string
	// Hook faqat sinovlar uchun: ("show-starting" — xona yaratishdan oldin, "show-updated" — tranzaksiya ochiq turganda) chaqiriladi, poyga holatini ushlab turish uchun.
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

func (s *Service) media() (*Config, error) {
	if s.Config == nil {
		return nil, &httpx.APIError{Code: "capability_unavailable", Message: "Screen sharing is not configured"}
	}
	return s.Config, nil
}

var notShowing = &httpx.APIError{Code: "conflict", Message: "Nothing is being shown", Reason: "not_showing"}

func (s *Service) access(identity, role string, video any) (ShowAccess, error) {
	cfg, err := s.media()
	if err != nil {
		return ShowAccess{}, err
	}
	// `publicOrigin.replace(/^https:/, 'wss:')`: faqat boshidagi sxema almashadi.
	url := s.PublicOrigin
	if rest, ok := strings.CutPrefix(url, "https:"); ok {
		url = "wss:" + rest
	}
	return ShowAccess{Role: role, URL: url, Token: AccessToken(*cfg, identity, video, s.now())}, nil
}

type lessonRow struct{ id, organizationID, siteID, roomID, teacherUserID, status string }

// owned Nest `#owned`: begona va noma’lum dars bir xil rad etiladi; `command.issue` (o‘z darsi yoki admin).
func (s *Service) owned(ctx context.Context, a *access.Actor, corr, lessonID string) (*lessonRow, error) {
	on := audit.Target{TargetType: "lesson", TargetID: lessonID}
	if httpx.IsUUID(lessonID) {
		var l lessonRow
		err := s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, teacher_user_id, status FROM lessons WHERE id = $1 AND organization_id = $2`,
			lessonID, a.OrganizationID).Scan(&l.id, &l.organizationID, &l.siteID, &l.roomID, &l.teacherUserID, &l.status)
		if err == nil {
			on.TargetID = l.id
			return &l, access.Require(ctx, s.DB, a, corr, "command.issue",
				access.Target{OrganizationID: l.organizationID, SiteID: &l.siteID, RoomID: l.roomID, OwnerUserID: l.teacherUserID}, on)
		}
		if err != sql.ErrNoRows {
			return nil, err
		}
	}
	return nil, access.Deny(ctx, s.DB, a, corr, "command.issue", on, nil)
}

func (s *Service) audit(ctx context.Context, tx *sql.Tx, a *access.Actor, corr string, l *lessonRow, action string, details map[string]any) error {
	org, site := l.organizationID, l.siteID
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, ActorUserID: &a.UserID, Action: action,
		TargetType: "lesson", TargetID: l.id, Result: "succeeded", Details: details}, corr)
}

// Start POST /lessons/:lessonId/show. deviceID berilsa o‘qituvchi emas, shu o‘quvchi kompyuterining ekrani ko‘rsatiladi.
func (s *Service) Start(ctx context.Context, a *access.Actor, corr, lessonID string, deviceID *string) (*StartedShow, error) {
	lesson, err := s.owned(ctx, a, corr, lessonID)
	if err != nil {
		return nil, err
	}
	if _, err := s.media(); err != nil {
		return nil, err
	}
	if lesson.status != "active" {
		return nil, &httpx.APIError{Code: "conflict", Message: "Lesson has ended", Reason: "lesson_ended"}
	}
	if deviceID != nil {
		if err := s.presentable(ctx, lesson.id, *deviceID); err != nil {
			return nil, err
		}
	}
	showID := newUUID()
	s.hook("show-starting")
	if err := s.Rooms.CreateRoom(ctx, showID, 600, s.now()); err != nil {
		return nil, &httpx.APIError{Code: "upstream_unavailable", Message: "Media server is not available"}
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var before sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT show_id FROM lessons WHERE id = $1 FOR UPDATE`, lesson.id).Scan(&before); err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	var updated string
	err = tx.QueryRowContext(ctx, `UPDATE lessons SET show_id = $2, show_seen_at = $3, show_device_id = $4 WHERE id = $1 AND status = 'active' RETURNING id`,
		lesson.id, showID, s.now(), deviceID).Scan(&updated)
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	live := err == nil
	if live {
		s.hook("show-updated")
	}
	// Shu orada dars tugagan: yaratilgan xona o‘chiriladi. Oldingi ko‘rsatuv xonasi ham yopiladi.
	stale := ""
	if !live {
		stale = showID
	} else if before.Valid {
		stale = before.String
	}
	if stale != "" {
		if err := events.Enqueue(ctx, tx, lesson.organizationID, "media.close", map[string]any{"roomName": stale}, s.now()); err != nil {
			return nil, err
		}
	}
	if live {
		var details map[string]any
		if deviceID != nil {
			details = map[string]any{"deviceId": *deviceID}
		}
		if err := s.audit(ctx, tx, a, corr, lesson, "lesson.show_start", details); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	if !live {
		return nil, &httpx.APIError{Code: "conflict", Message: "Lesson has ended", Reason: "lesson_ended"}
	}
	// O‘quvchi taqdim etsa o‘qituvchi faqat ko‘radi.
	var granted ShowAccess
	if deviceID != nil {
		granted, err = s.access(a.UserID, "watch", watchGrant{Room: showID, RoomJoin: true, CanSubscribe: true})
	} else {
		granted, err = s.access(a.UserID, "publish", publishGrant{Room: showID, RoomJoin: true, CanPublish: true, CanPublishSources: []string{"screen_share", "screen_share_audio"}})
	}
	if err != nil {
		return nil, err
	}
	return &StartedShow{Role: granted.Role, URL: granted.URL, Token: granted.Token, ShowID: showID}, nil
}

// Renew POST /lessons/:lessonId/show/renew: lease’i tugagan yoki almashtirilgan ko‘rsatuv uchun 409 not_showing.
func (s *Service) Renew(ctx context.Context, a *access.Actor, corr, lessonID, showID string) error {
	lesson, err := s.owned(ctx, a, corr, lessonID)
	if err != nil {
		return err
	}
	now := s.now()
	var id string
	err = s.DB.QueryRowContext(ctx, `UPDATE lessons SET show_seen_at = $2 WHERE id = $1 AND status = 'active' AND show_id = $3 AND show_seen_at > $4 RETURNING id`,
		lesson.id, now, showID, now.Add(-showLease)).Scan(&id)
	if err == sql.ErrNoRows {
		return notShowing
	}
	return err
}

// Stop DELETE /lessons/:lessonId/show: boshqa (yangiroq) ko‘rsatuvga tegmaydi.
func (s *Service) Stop(ctx context.Context, a *access.Actor, corr, lessonID, showID string) error {
	lesson, err := s.owned(ctx, a, corr, lessonID)
	if err != nil {
		return err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var id string
	err = tx.QueryRowContext(ctx, `UPDATE lessons SET show_id = NULL, show_seen_at = NULL, show_device_id = NULL WHERE id = $1 AND show_id = $2 RETURNING id`, lesson.id, showID).Scan(&id)
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	if err := events.Enqueue(ctx, tx, lesson.organizationID, "media.close", map[string]any{"roomName": showID}, s.now()); err != nil {
		return err
	}
	if err := s.audit(ctx, tx, a, corr, lesson, "lesson.show_stop", nil); err != nil {
		return err
	}
	return tx.Commit()
}

// ExpireShows Nest `expireShows` (maintenance): yangilanmay qolgan (lease 30 s) yoki taqdim etuvchi kompyuteri yo‘qolgan
// (yurak urishi yo‘q yoki 60 s dan eski) ko‘rsatuvlarni tugatadi va media xonasini `media.close` bilan yopishga qo‘yadi.
// Ekran uzatish o‘chiq bo‘lsa hech narsa qilmaydi.
func (s *Service) ExpireShows(ctx context.Context, now time.Time) error {
	if s.Config == nil {
		return nil
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT id, show_id, organization_id FROM lessons
		WHERE show_id IS NOT NULL AND (show_seen_at <= $1 OR EXISTS (SELECT 1 FROM devices d WHERE d.id = lessons.show_device_id
			AND (d.last_heartbeat_at IS NULL OR d.last_heartbeat_at <= $2)))
		FOR UPDATE`, now.Add(-showLease), now.Add(-2*staleAfter))
	if err != nil {
		return err
	}
	type stale struct{ id, show, org string }
	var found []stale
	for rows.Next() {
		var l stale
		if err := rows.Scan(&l.id, &l.show, &l.org); err != nil {
			rows.Close()
			return err
		}
		found = append(found, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, l := range found {
		if _, err := tx.ExecContext(ctx, `UPDATE lessons SET show_id = NULL, show_seen_at = NULL, show_device_id = NULL WHERE id = $1`, l.id); err != nil {
			return err
		}
		if err := events.Enqueue(ctx, tx, l.org, "media.close", map[string]any{"roomName": l.show}, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// presentable faqat shu darsda turgan va hozir online kompyuter taqdim eta oladi.
func (s *Service) presentable(ctx context.Context, lessonID, deviceID string) error {
	var beat sql.NullTime
	err := s.DB.QueryRowContext(ctx, `SELECT d.last_heartbeat_at FROM lesson_devices ld JOIN devices d ON d.id = ld.device_id
		WHERE ld.lesson_id = $1 AND ld.device_id = $2 AND ld.released_at IS NULL`, lessonID, deviceID).Scan(&beat)
	if err == sql.ErrNoRows {
		return &httpx.APIError{Code: "conflict", Message: "This computer is not in the lesson", Reason: "not_in_lesson"}
	}
	if err != nil {
		return err
	}
	if !beat.Valid || s.now().Sub(beat.Time) >= staleAfter {
		return &httpx.APIError{Code: "device_offline"}
	}
	return nil
}

// deviceShow qurilmaning faol darsidagi jonli ko‘rsatuv. teacherOnly (mahalliy ko‘ruvchi): o‘quvchi taqdimoti yoki overlay qulfida yopiq.
func (s *Service) deviceShow(ctx context.Context, device deviceauth.Device, teacherOnly bool) (ShowStatus, sql.NullString, error) {
	var out ShowStatus
	var presenter sql.NullString
	if _, err := s.media(); err != nil {
		return out, presenter, err
	}
	var seen sql.NullTime
	var locked bool
	var show sql.NullString
	err := s.DB.QueryRowContext(ctx, `SELECT l.id, l.show_id, l.show_seen_at, l.show_device_id, ld.overlay_locked FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
		WHERE ld.device_id = $1 AND l.organization_id = $2 AND l.site_id = $3 AND ld.released_at IS NULL AND l.status = 'active'`,
		device.ID, device.OrganizationID, device.SiteID).Scan(&out.LessonID, &show, &seen, &presenter, &locked)
	if err != nil && err != sql.ErrNoRows {
		return out, presenter, err
	}
	if err == sql.ErrNoRows || !show.Valid || !seen.Valid || s.now().Sub(seen.Time) >= showLease || teacherOnly && (locked || presenter.Valid) {
		return out, presenter, notShowing
	}
	out.ShowID = show.String
	return out, presenter, nil
}

// Status GET /device/show/status: tomoshabin token olmasdan joriy o‘qituvchi ko‘rsatuvini tekshiradi.
func (s *Service) Status(ctx context.Context, device deviceauth.Device) (*ShowStatus, error) {
	status, _, err := s.deviceShow(ctx, device, true)
	if err != nil {
		return nil, err
	}
	return &status, nil
}

// Watch GET /device/show: kompyuter joriy ko‘rsatuvga token oladi. expected berilsa (mahalliy mijoz) shu ko‘rsatuvga bog‘lanadi
// va o‘qituvchi ekrani bo‘lmasa yoki overlay qulfi bo‘lsa yopiq.
func (s *Service) Watch(ctx context.Context, device deviceauth.Device, expected *string) (*ShowAccess, error) {
	status, presenter, err := s.deviceShow(ctx, device, expected != nil)
	if err != nil {
		return nil, err
	}
	showID := status.ShowID
	if expected != nil && *expected != showID {
		return nil, notShowing
	}
	// Sinfdoshlar bir-birining qurilma id’sini ko‘rmaydi: tomoshabin yashirin, taqdim etuvchi xona nomi bilan.
	if presenter.Valid && presenter.String == device.ID {
		granted, err := s.access("presenter-"+showID, "publish", publishGrant{Room: showID, RoomJoin: true, CanPublish: true, CanPublishSources: []string{"screen_share"}})
		return &granted, err
	}
	granted, err := s.access(device.ID, "watch", watchGrant{Room: showID, RoomJoin: true, CanSubscribe: true, Hidden: true})
	return &granted, err
}

// newUUID `randomUUID()`: v4.
func newUUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
