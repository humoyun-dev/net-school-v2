package thumbnails

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// post `POST /device/thumbnails`: ChromeOS kengaytmasi WS sarlavhalarini qo‘ya olmaydi, kadr imzolangan POST bilan keladi
// (imzo aynan yuborilgan JPEG baytlari ustida). Tartib Nest’dagidek: parser (413), imzo (401), doira (409), JPEG (400), tezlik (429).
func (h *Hub) post(c *httpx.Ctx) {
	device, body, ok := c.AuthenticateDeviceRaw("image/jpeg", MaxBytes)
	if !ok {
		return
	}
	ctx, cancel := httpx.Work(c)
	defer cancel()
	lessonID, ok, err := h.scopeOf(ctx, device.ID)
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	if !ok {
		httpx.Respond(c, &httpx.APIError{Code: "conflict"})
		return
	}
	if body == nil { // parser faqat `image/jpeg` ni buferlaydi
		httpx.Respond(c, httpx.Validation)
		return
	}
	switch h.Store.Put(device.ID, lessonID, body) {
	case TooFast:
		httpx.Respond(c, httpx.RateLimited)
	case NotJPEG:
		httpx.Respond(c, httpx.Validation)
	default:
		c.W.WriteHeader(http.StatusNoContent)
	}
}

// latest `GET /lessons/:lessonId/devices/:deviceId/thumbnail`: dars egasi (o‘qituvchi yoki admin) uchun qurilmaning oxirgi
// kadri. Muvaffaqiyatli o‘qish audit qilinmaydi, kadr xotiradan beriladi.
func (h *Hub) latest(c *httpx.Ctx) {
	ctx, cancel := httpx.Work(c)
	defer cancel()
	lessonID, deviceID := c.R.PathValue("lessonId"), c.R.PathValue("deviceId")
	// Noma’lum, begona va noto‘g‘ri formatli ID’lar bir xil audit qilingan 403 beradi.
	l, err := h.lesson(ctx, c.Actor.OrganizationID, lessonID)
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	if l == nil {
		httpx.Respond(c, access.Deny(ctx, h.db, c.Actor, c.CorrelationID, "remote.view", audit.Target{TargetType: "lesson", TargetID: lessonID}, nil))
		return
	}
	if err := access.Require(ctx, h.db, c.Actor, c.CorrelationID, "remote.view", l.target(),
		audit.Target{TargetType: "lesson", TargetID: l.id}); err != nil {
		httpx.Respond(c, err)
		return
	}
	member := false
	if httpx.IsUUID(deviceID) {
		err = h.db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM lesson_devices ld JOIN devices d ON d.id = ld.device_id
			WHERE ld.lesson_id = $1 AND ld.device_id = $2 AND ld.released_at IS NULL AND d.retired_at IS NULL)`, l.id, deviceID).Scan(&member)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
	}
	if !member {
		httpx.Respond(c, access.Deny(ctx, h.db, c.Actor, c.CorrelationID, "remote.view", audit.Target{TargetType: "device", TargetID: deviceID}, &l.siteID))
		return
	}
	frame, ok := h.Store.Latest(deviceID, l.id, false)
	if !ok {
		httpx.Respond(c, &httpx.APIError{Code: "not_found", Message: "No recent frame"})
		return
	}
	hd := c.W.Header()
	hd.Set("Cache-Control", "no-store")
	hd.Set("X-Ns-Frame-Seq", strconv.FormatInt(frame.Seq, 10))
	hd.Set("X-Ns-Frame-At", frame.At.UTC().Format("2006-01-02T15:04:05.000Z"))
	hd.Set("Content-Type", "image/jpeg")
	hd.Set("Content-Length", strconv.Itoa(len(frame.JPEG)))
	c.W.Write(frame.JPEG)
}

type lessonRow struct {
	id, organizationID, siteID, roomID, teacherID, status string
}

func (l *lessonRow) target() access.Target {
	return access.Target{OrganizationID: l.organizationID, SiteID: &l.siteID, RoomID: l.roomID, OwnerUserID: l.teacherID}
}

// lesson tashkilot doirasida; yaroqsiz, begona yoki noma’lum ID uchun nil.
func (h *Hub) lesson(ctx context.Context, orgID, lessonID string) (*lessonRow, error) {
	if !httpx.IsUUID(lessonID) {
		return nil, nil
	}
	var l lessonRow
	err := h.db.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, teacher_user_id, status FROM lessons
		WHERE id = $1 AND organization_id = $2`, lessonID, orgID).Scan(&l.id, &l.organizationID, &l.siteID, &l.roomID, &l.teacherID, &l.status)
	return orNil(&l, err)
}

// orNil sql.ErrNoRows ni nil, nil ga aylantiradi.
func orNil[T any](v *T, err error) (*T, error) {
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return v, nil
}
