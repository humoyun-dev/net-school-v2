// Package remotesessions masofaviy sessiyalar (apps/api/src/modules/remote-sessions). Hozircha faqat yopish: dars tugashi va
// muddat (lease) tugashi.
package remotesessions

import (
	"context"
	"database/sql"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
)

// CloseByLesson closing.ts `closeRemoteSessions` ({ lessonId } ko‘lami): chaqiruvchining tranzaksiyasida darsning
// yopilmagan sessiyalarini yopadi, lease’larni o‘chiradi, har xonali sessiya uchun voqea, `remote.revoke` outbox qatori
// va audit yozadi. Lock tartibi: sessiya qatorlari, so‘ng xona lock’i; chaqiruvchi o‘z xona voqeasini shundan keyin yozadi.
// shortcut: gateway soketlarini darhol uzish (Outbox.sessionsClosed) va `{ all }` ko‘lami
// Task 15 (remotesessions + gateway) da keladi. `remote.revoke` qatorlarini ham Task 15 bajaradi (workers/outbox.go).
func CloseByLesson(ctx context.Context, tx *sql.Tx, lessonID, reason string, at time.Time, closedBy *string, corr string) error {
	_, err := closeWhere(ctx, tx, `lesson_id = $1`, lessonID, reason, at, closedBy, corr)
	return err
}

// CloseByDevice `{ deviceId }` ko‘lami: qurilma xonadan chiqqanda yoki retire qilinganda uning yopilmagan sessiyalari.
func CloseByDevice(ctx context.Context, tx *sql.Tx, deviceID, reason string, at time.Time, closedBy *string, corr string) error {
	_, err := closeWhere(ctx, tx, `device_id = $1`, deviceID, reason, at, closedBy, corr)
	return err
}

// CloseExpired `{ expiredAt }` ko‘lami (maintenance): muddati (`expires_at`, control’da lease ham) at ga yetgan sessiyalar.
// Takeover qilingan eski sessiya ham shu yerda yopiladi: uning muddati lease bilan birga o‘tgan. Yopilganlar soni qaytadi.
func CloseExpired(ctx context.Context, tx *sql.Tx, at time.Time, corr string) (int, error) {
	return closeWhere(ctx, tx, `expires_at <= $1`, at, "lease_expired", at, nil, corr)
}

func closeWhere(ctx context.Context, tx *sql.Tx, where string, arg any, reason string, at time.Time, closedBy *string, corr string) (int, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, organization_id, site_id, room_id, lesson_id, device_id, mode FROM remote_sessions
		WHERE `+where+` AND status <> 'closed' ORDER BY id FOR UPDATE`, arg)
	if err != nil {
		return 0, err
	}
	type session struct {
		id, org, site, device, mode string
		room, lesson                *string
	}
	var open []session
	for rows.Next() {
		var s session
		if err := rows.Scan(&s.id, &s.org, &s.site, &s.room, &s.lesson, &s.device, &s.mode); err != nil {
			rows.Close()
			return 0, err
		}
		open = append(open, s)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(open) == 0 {
		return 0, err
	}
	for _, s := range open {
		if _, err := tx.ExecContext(ctx, `UPDATE remote_sessions SET status = 'closed', closed_at = $2, close_reason = $3, closed_by = $4 WHERE id = $1`, s.id, at, reason, closedBy); err != nil {
			return 0, err
		}
		// Yopilgan sessiya lease ushlamaydi: qurilma darhol boshqa controller uchun bo‘sh.
		if _, err := tx.ExecContext(ctx, `DELETE FROM control_leases WHERE session_id = $1`, s.id); err != nil {
			return 0, err
		}
	}
	// Xonasiz sessiyada xona lock’i, voqea va uyg‘otish yo‘q.
	var roomIDs []string
	for _, s := range open {
		if s.room != nil {
			roomIDs = append(roomIDs, *s.room)
		}
	}
	if err := events.LockRooms(ctx, tx, roomIDs...); err != nil {
		return 0, err
	}
	byOrg := map[string][]string{}
	var orgs []string
	for _, s := range open {
		if s.room != nil {
			if err := events.Append(ctx, tx, events.Event{OrganizationID: s.org, SiteID: s.site, RoomID: *s.room, LessonID: s.lesson,
				Type: "remote_session.closed", Data: map[string]any{"sessionId": s.id, "deviceId": s.device, "mode": s.mode, "reason": reason}}, at); err != nil {
				return 0, err
			}
		}
		if err := events.Enqueue(ctx, tx, s.org, "remote.revoke", map[string]any{"sessionId": s.id}, at); err != nil {
			return 0, err
		}
		org, site := s.org, s.site
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, ActorUserID: closedBy, Action: "remote_session.close",
			TargetType: "remote_session", TargetID: s.id, Result: "succeeded", Details: map[string]any{"reason": reason}}, corr); err != nil {
			return 0, err
		}
		if s.room != nil {
			if _, ok := byOrg[s.org]; !ok {
				orgs = append(orgs, s.org)
			}
			byOrg[s.org] = append(byOrg[s.org], *s.room)
		}
	}
	for _, org := range orgs {
		ids := slices.Compact(slices.Sorted(slices.Values(byOrg[org])))
		if err := events.Enqueue(ctx, tx, org, "notify.rooms", map[string]any{"roomIds": ids}, at); err != nil {
			return 0, err
		}
	}
	return len(open), nil
}
