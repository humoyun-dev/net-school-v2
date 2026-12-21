package lessons

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

// Restart contracts `roomRestartSchema.restart`: xonada hali boshlanmagan dars-tugashi qayta yuklashi.
type Restart struct {
	LessonID    string     `json:"lessonId"`
	RunAt       httpx.Time `json:"runAt"`
	DeviceCount int        `json:"deviceCount"`
	CanManage   bool       `json:"canManage"`
}

type scheduled struct {
	id, lessonID string
	runAt        time.Time
	deviceIDs    []string
}

func parseScope(raw string) ([]string, error) {
	var scope struct {
		DeviceIDs []string `json:"deviceIds"`
	}
	return scope.DeviceIDs, json.Unmarshal([]byte(raw), &scope)
}

// warnRestart ogohlantirish yopilgan dars qurilmalariga ham yetadi: hub yopilgan dars uchun faqat `message.show` yetkazadi.
// Matn nisbiy ("N daqiqadan keyin"): kech yetsa yolg‘on bo‘ladi, shuning uchun 1 daqiqa yashaydi.
func warnRestart(ctx context.Context, tx *sql.Tx, l *lessonRow, deviceIDs []string, now time.Time, delayMinutes int, issuedBy string) error {
	payload, err := jsonord.Marshal(map[string]any{"text": fmt.Sprintf("Dars tugadi. Ishingizni saqlang: kompyuter %d daqiqadan keyin qayta yuklanadi.", delayMinutes)})
	if err != nil {
		return err
	}
	var command string
	if err := tx.QueryRowContext(ctx, `INSERT INTO commands (organization_id, site_id, lesson_id, issued_by, type, payload, issued_at, expires_at)
		VALUES ($1, $2, $3, $4, 'message.show', $5::jsonb, $6, $7) RETURNING id`,
		l.organizationID, l.siteID, l.id, issuedBy, string(payload), now, now.Add(time.Minute)).Scan(&command); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO command_targets (command_id, device_id, organization_id, status, updated_at)
		SELECT $1, d, $3, 'pending', $4 FROM unnest($2::uuid[]) d`, command, pq.Array(deviceIDs), l.organizationID, now)
	return err
}

// scheduleRestart qayta yuklash — oddiy rejalashtirilgan quvvat amali (ADR 0010): PowerWorker bajaradi, majburiy bosqich ham o‘shada.
func scheduleRestart(ctx context.Context, tx *sql.Tx, l *lessonRow, deviceIDs []string, now time.Time, delayMinutes int, requestedBy string) error {
	if len(deviceIDs) == 0 {
		return nil
	}
	scope, err := jsonord.Marshal(map[string]any{"kind": "devices", "deviceIds": deviceIDs})
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO power_actions (organization_id, lesson_id, type, scope, site_ids, status, run_at, requested_by, created_at)
		VALUES ($1, $2, 'reboot', $3::jsonb, $4, 'scheduled', $5, $6, $7)`,
		l.organizationID, l.id, string(scope), pq.Array([]string{l.siteID}), now.Add(time.Duration(delayMinutes)*time.Minute), requestedBy, now); err != nil {
		return err
	}
	return warnRestart(ctx, tx, l, deviceIDs, now, delayMinutes, requestedBy)
}

// withdrawWarnings yetib bormagan ogohlantirishlar: yopilgan darsda ochiq `message.show` faqat shular.
func withdrawWarnings(ctx context.Context, tx *sql.Tx, lessonIDs []string, now time.Time) error {
	if len(lessonIDs) == 0 {
		return nil
	}
	_, err := tx.ExecContext(ctx, `UPDATE command_targets SET status = 'cancelled', updated_at = $2, finished_at = $2
		WHERE status IN ('pending', 'sent') AND command_id IN (SELECT id FROM commands WHERE lesson_id = ANY($1::uuid[]) AND type = 'message.show')`,
		pq.Array(lessonIDs), now)
	return err
}

// cancelRestarts yangi dars: shu xonaning va shu qurilmalarning (boshqa xonadan ko‘chirilgan) dars-tugashi qayta yuklashi to‘xtaydi.
// Boshlanmagan amal bekor qilinadi; boshlanganida ham yumshoq, ham majburiy bosqichning qolgan yuborishlari to‘xtaydi.
func cancelRestarts(ctx context.Context, tx *sql.Tx, organizationID, roomID string, deviceIDs []string, now time.Time) error {
	// PowerWorker shu qatorni qulflagan bo‘lsa kutiladi va yangi holati ko‘riladi.
	rows, err := tx.QueryContext(ctx, `SELECT pa.id, pa.status, pa.lesson_id, pa.scope::text, l.room_id FROM power_actions pa
		JOIN lessons l ON l.id = pa.lesson_id WHERE pa.organization_id = $1 AND pa.status IN ('scheduled', 'running') FOR UPDATE OF pa`, organizationID)
	if err != nil {
		return err
	}
	type action struct{ id, status, lesson, scope, room string }
	var found []action
	for rows.Next() {
		var a action
		if err := rows.Scan(&a.id, &a.status, &a.lesson, &a.scope, &a.room); err != nil {
			rows.Close()
			return err
		}
		found = append(found, a)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	var hitLessons []string
	for _, a := range found {
		ids, err := parseScope(a.scope)
		if err != nil {
			return err
		}
		if a.room != roomID && !slices.ContainsFunc(ids, func(d string) bool { return slices.Contains(deviceIDs, d) }) {
			continue
		}
		if a.status == "scheduled" {
			_, err = tx.ExecContext(ctx, `UPDATE power_actions SET status = 'cancelled', completed_at = $2 WHERE id = $1`, a.id, now)
		} else {
			_, err = tx.ExecContext(ctx, `UPDATE power_action_targets SET status = 'cancelled', finished_at = $2, updated_at = $2
				WHERE action_id = $1 AND status IN ('pending', 'sent')`, a.id, now)
		}
		if err != nil {
			return err
		}
		hitLessons = append(hitLessons, a.lesson)
	}
	return withdrawWarnings(ctx, tx, hitLessons, now)
}

// RoomRestart GET /rooms/:roomId/restart: xonaning kutilayotgan qayta yuklashi yoki nil.
func (s *Service) RoomRestart(ctx context.Context, a *access.Actor, corr, roomID string) (*Restart, error) {
	room, err := s.room(ctx, a, corr, roomID, "lesson.read")
	if err != nil {
		return nil, err
	}
	var scope, teacher, lessonID string
	var runAt time.Time
	err = s.DB.QueryRowContext(ctx, `SELECT pa.lesson_id, pa.run_at, pa.scope::text, l.teacher_user_id FROM power_actions pa JOIN lessons l ON l.id = pa.lesson_id
		WHERE l.room_id = $1 AND pa.status = 'scheduled' ORDER BY pa.run_at DESC LIMIT 1`, room.id).Scan(&lessonID, &runAt, &scope, &teacher)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	ids, err := parseScope(scope)
	if err != nil {
		return nil, err
	}
	// Rad etishni auditga yozmaydigan tekshiruv: tugmalarni ko‘rsatish uchun.
	allowed := access.Authorize(*a, "lesson.restart", access.Target{OrganizationID: room.organizationID, SiteID: &room.siteID, RoomID: room.id, OwnerUserID: teacher})
	return &Restart{LessonID: lessonID, RunAt: httpx.Time(runAt), DeviceCount: len(ids), CanManage: allowed}, nil
}

func (s *Service) restartable(ctx context.Context, a *access.Actor, corr, lessonID string) (*lessonRow, error) {
	l, err := s.find(ctx, a, corr, lessonID, "lesson.restart")
	if err != nil {
		return nil, err
	}
	return l, s.requireOwner(ctx, a, corr, "lesson.restart", l)
}

var noPendingRestart = &httpx.APIError{Code: "conflict", Message: "No pending restart"}

// RestartNow POST /lessons/:lessonId/restart: kutilayotgan qayta yuklashni 1 daqiqaga suradi.
func (s *Service) RestartNow(ctx context.Context, a *access.Actor, corr, lessonID, key string) (int, json.RawMessage, error) {
	l, err := s.restartable(ctx, a, corr, lessonID)
	if err != nil {
		return 0, nil, err
	}
	return idempotency.Run(ctx, s.DB, a.UserID, "POST /lessons/"+l.id+"/restart", key, map[string]any{}, 200, func(tx *sql.Tx) (any, error) {
		now := s.now()
		soon := now.Add(time.Minute)
		// Faqat oldinga suriladi: takror bosish qayta yuklashni kechiktirmaydi va qayta ogohlantirmaydi.
		// `scheduled` sharti: PowerWorker boshlab yuborgan amal o‘zgartirilmaydi.
		var runAt time.Time
		var scope string
		err := tx.QueryRowContext(ctx, `UPDATE power_actions SET run_at = $2 WHERE lesson_id = $1 AND status = 'scheduled' AND run_at > $2
			RETURNING run_at, scope::text`, l.id, soon).Scan(&runAt, &scope)
		if err == sql.ErrNoRows {
			err = tx.QueryRowContext(ctx, `SELECT run_at, scope::text FROM power_actions WHERE lesson_id = $1 AND status = 'scheduled' LIMIT 1`, l.id).Scan(&runAt, &scope)
			if err == sql.ErrNoRows {
				return nil, noPendingRestart
			}
			if err != nil {
				return nil, err
			}
			ids, err := parseScope(scope)
			return map[string]any{"restart": Restart{LessonID: l.id, RunAt: httpx.Time(runAt), DeviceCount: len(ids), CanManage: true}}, err
		}
		if err != nil {
			return nil, err
		}
		ids, err := parseScope(scope)
		if err != nil {
			return nil, err
		}
		if err := withdrawWarnings(ctx, tx, []string{l.id}, now); err != nil {
			return nil, err
		}
		if err := warnRestart(ctx, tx, l, ids, now, 1, a.UserID); err != nil {
			return nil, err
		}
		if err := events.Enqueue(ctx, tx, l.organizationID, "notify.devices", map[string]any{"deviceIds": ids}, now); err != nil {
			return nil, err
		}
		if err := s.audit(ctx, tx, l, &a.UserID, "lesson.restart", corr, map[string]any{"deviceCount": len(ids)}); err != nil {
			return nil, err
		}
		return map[string]any{"restart": Restart{LessonID: l.id, RunAt: httpx.Time(runAt), DeviceCount: len(ids), CanManage: true}}, nil
	})
}

// RestartCancel DELETE /lessons/:lessonId/restart.
func (s *Service) RestartCancel(ctx context.Context, a *access.Actor, corr, lessonID string) error {
	l, err := s.restartable(ctx, a, corr, lessonID)
	if err != nil {
		return err
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		now := s.now()
		res, err := tx.ExecContext(ctx, `UPDATE power_actions SET status = 'cancelled', completed_at = $2 WHERE lesson_id = $1 AND status = 'scheduled'`, l.id, now)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return noPendingRestart
		}
		if err := withdrawWarnings(ctx, tx, []string{l.id}, now); err != nil {
			return err
		}
		return s.audit(ctx, tx, l, &a.UserID, "lesson.restart_cancel", corr, map[string]any{})
	})
}
