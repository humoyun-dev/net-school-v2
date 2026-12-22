package helprequests

import (
	"context"
	"database/sql"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Deps yordam so‘rovi yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti.
type Deps struct {
	DB  *sql.DB
	Now func() time.Time
}

// Service help-requests.service.ts: qo‘l ko‘tarish matnsiz, bir (dars, qurilma) uchun eng ko‘pi bilan bitta ochiq so‘rov.
// Faqat voqealar yoziladi (audit yo‘q). Lock tartibi (ADR 0008): avval qatorlar (dars, a’zolik, yordam), keyin xona lock’i.
type Service struct {
	DB  *sql.DB
	Now func() time.Time
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Raise POST /device/help-request: qurilmaning faol darsida; ochiq so‘rov bo‘lsa o‘sha qaytadi va yangi voqea yozilmaydi.
func (s *Service) Raise(ctx context.Context, device deviceauth.Device) (*Request, error) {
	var joined string
	err := s.DB.QueryRowContext(ctx, `SELECT lesson_id FROM lesson_devices WHERE device_id = $1 AND released_at IS NULL LIMIT 1`, device.ID).Scan(&joined)
	if err == sql.ErrNoRows {
		return nil, &httpx.APIError{Code: "conflict", Message: "Device is not in an active lesson"}
	}
	if err != nil {
		return nil, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Dars FOR SHARE: endLesson’ning UPDATE’i commit’gacha kutadi, shuning uchun yopilgan darsga so‘rov yozilmaydi,
	// yozilgani esa endLesson’ning clearOpen’ida ko‘rinadi.
	var organization, site, room, lesson, status string
	err = tx.QueryRowContext(ctx, `SELECT organization_id, site_id, room_id, id, status FROM lessons WHERE id = $1 FOR SHARE`, joined).
		Scan(&organization, &site, &room, &lesson, &status)
	if err == sql.ErrNoRows || err == nil && status != "active" {
		return nil, &httpx.APIError{Code: "conflict", Message: "Lesson has ended"}
	}
	if err != nil {
		return nil, err
	}
	// A’zolik qatori ham: qurilma chiqishi (released_at UPDATE) shu so‘rovni ko‘rib yopadi.
	var member string
	err = tx.QueryRowContext(ctx, `SELECT ld.device_id FROM lesson_devices ld JOIN devices d ON d.id = ld.device_id
		WHERE ld.lesson_id = $1 AND ld.device_id = $2 AND ld.released_at IS NULL AND d.retired_at IS NULL FOR SHARE OF ld`, lesson, device.ID).Scan(&member)
	if err == sql.ErrNoRows {
		return nil, &httpx.APIError{Code: "conflict", Message: "Device has left the lesson"}
	}
	if err != nil {
		return nil, err
	}
	at := s.now()
	created, err := scanRequest(tx.QueryRowContext(ctx, `INSERT INTO help_requests (organization_id, site_id, room_id, lesson_id, device_id, raised_at)
		VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING `+requestColumns, organization, site, room, lesson, device.ID, at))
	if err == sql.ErrNoRows {
		// Parallel so‘rov yozgan (commit bo‘lgan): ochiq qator o‘sha.
		existing, err := scanRequest(tx.QueryRowContext(ctx, `SELECT `+requestColumns+` FROM help_requests WHERE lesson_id = $1 AND device_id = $2 AND cleared_at IS NULL`, lesson, device.ID))
		if err != nil {
			return nil, err
		}
		return existing, nil
	}
	if err != nil {
		return nil, err
	}
	if err := events.Append(ctx, tx, events.Event{OrganizationID: organization, SiteID: site, RoomID: room, LessonID: &lesson,
		Type: "help_request.raised", Data: map[string]any{"helpRequestId": created.ID, "deviceId": device.ID}}, at); err != nil {
		return nil, err
	}
	if err := events.Enqueue(ctx, tx, organization, "notify.rooms", map[string]any{"roomIds": []string{room}}, at); err != nil {
		return nil, err
	}
	return created, tx.Commit()
}

// Withdraw DELETE /device/help-request: qurilma o‘z ochiq so‘rovini qaytarib oladi; so‘rov bo‘lmasa no-op.
func (s *Service) Withdraw(ctx context.Context, device deviceauth.Device) error {
	return s.closeWhere(ctx, `device_id = $1 AND cleared_at IS NULL`, device.ID, "device", nil)
}

// Clear DELETE /help-requests/:id: dars egasi yoki site/org admin (`help.clear`). Allaqachon yopilgan so‘rov o‘zgarmaydi.
// Topilmagan yoki begona so‘rov — bir xil audit qilingan 403.
func (s *Service) Clear(ctx context.Context, a *access.Actor, corr, helpRequestID string) error {
	if a == nil {
		return access.ErrUnauthenticated
	}
	on := audit.Target{TargetType: "help_request", TargetID: helpRequestID}
	var organization, site, room, id, teacher string
	err := sql.ErrNoRows
	if httpx.IsUUID(helpRequestID) {
		err = s.DB.QueryRowContext(ctx, `SELECT h.id, h.organization_id, h.site_id, h.room_id, l.teacher_user_id FROM help_requests h JOIN lessons l ON l.id = h.lesson_id
			WHERE h.id = $1 AND h.organization_id = $2`, helpRequestID, a.OrganizationID).Scan(&id, &organization, &site, &room, &teacher)
	}
	if err == sql.ErrNoRows {
		return access.Deny(ctx, s.DB, a, corr, "help.clear", on, nil)
	}
	if err != nil {
		return err
	}
	if err := access.Require(ctx, s.DB, a, corr, "help.clear", access.Target{OrganizationID: organization, SiteID: &site, RoomID: room, OwnerUserID: teacher}, on); err != nil {
		return err
	}
	return s.closeWhere(ctx, `id = $1 AND cleared_at IS NULL`, id, "teacher", &a.UserID)
}

// closeWhere qator lock’i, keyin xona lock’i: faqat boshqa qator lock’i olmaydigan chaqiruvchilar (withdraw, clear).
func (s *Service) closeWhere(ctx context.Context, where string, arg any, reason string, clearedBy *string) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	at := s.now()
	cleared, err := release(ctx, tx, where, []any{arg}, reason, clearedBy, at)
	if err != nil {
		return err
	}
	if err := AnnounceCleared(ctx, tx, cleared, at); err != nil {
		return err
	}
	return tx.Commit()
}

// Routes help-requests.controller.ts va device-help.controller.ts.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now}
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/device/help-request", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			// deviceHelpRequestBodySchema: `z.strictObject({})`.
			if b, ok := httpx.ReadBody(c); !ok || len(b) != 0 {
				httpx.Respond(c, httpx.Validation)
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			help, err := s.Raise(ctx, device)
			if err != nil {
				httpx.Respond(c, err)
				return
			}
			httpx.SendJSON(c.W, c.R, http.StatusOK, help)
		}},
		{Method: "DELETE", Pattern: "/api/v1/device/help-request", Device: true, Handle: func(c *httpx.Ctx) {
			device, ok := c.AuthenticateDevice()
			if !ok {
				return
			}
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.Withdraw(ctx, device); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
		// Idempotency-Key kerak emas: takroriy DELETE no-op.
		{Method: "DELETE", Pattern: "/api/v1/help-requests/{helpRequestId}", Handle: func(c *httpx.Ctx) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			if err := s.Clear(ctx, c.Actor, c.CorrelationID, c.R.PathValue("helpRequestId")); err != nil {
				httpx.Respond(c, err)
				return
			}
			c.W.WriteHeader(http.StatusNoContent)
		}},
	}
}
