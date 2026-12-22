package remotesessions

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
)

const (
	// controlLease domain CONTROL_LEASE_MS.
	controlLease = 30 * time.Second
	// lessonlessMax domain LESSONLESS_SESSION_MAX_MS: darssiz sessiya shundan keyin yangilanmaydi.
	lessonlessMax = time.Hour
)

// Service remote-sessions.service.ts. Gateway nil — masofaviy ish stoli sozlanmagan (Nest `gateway.enabled === false`).
type Service struct {
	DB      *sql.DB
	Now     func() time.Time
	Mesh    *Mesh
	Gateway *gateway.Gateway

	mu         sync.Mutex
	activating map[string]chan struct{}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

func remoteAction(mode string) string {
	if mode == "control" {
		return "remote.control"
	}
	return "remote.view"
}

// lessonTarget egasi yo‘q (darssiz sessiya) bo‘lsa faqat admin o‘tadi; xonasiz qurilma sessiyasida faqat school_admin.
func lessonTarget(org, site string, room, teacher *string) access.Target {
	t := access.Target{OrganizationID: org, SiteID: &site}
	if room != nil {
		t.RoomID = *room
	}
	if teacher != nil {
		t.OwnerUserID = *teacher
	}
	return t
}

type queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// View `view`: sessiya va (control) lease.
func View(ctx context.Context, q queryer, id string) (*Session, error) {
	var out Session
	var closed, leaseExpires sql.NullTime
	var opened, expires time.Time
	var fencing sql.NullString
	err := q.QueryRowContext(ctx, `SELECT s.id, s.lesson_id, s.device_id, s.actor_user_id, s.mode, s.status, s.opened_at, s.expires_at,
			s.closed_at, s.close_reason, l.fencing::text, l.expires_at
		FROM remote_sessions s LEFT JOIN control_leases l ON l.session_id = s.id WHERE s.id = $1`, id).
		Scan(&out.ID, &out.LessonID, &out.DeviceID, &out.ActorUserID, &out.Mode, &out.Status, &opened, &expires, &closed, &out.CloseReason,
			&fencing, &leaseExpires)
	if err != nil {
		return nil, err
	}
	out.OpenedAt, out.ExpiresAt = httpx.Time(opened), httpx.Time(expires)
	if closed.Valid {
		t := httpx.Time(closed.Time)
		out.ClosedAt = &t
	}
	if fencing.Valid {
		out.Lease = &Lease{Fencing: fencing.String, ExpiresAt: httpx.Time(leaseExpires.Time)}
	}
	return &out, nil
}

type launch struct {
	scope, key string
	input      map[string]any
	mode       string
	org, site  string
	room       *string
	lessonID   *string
	deviceID   string
	precheck   func() error
	recheck    func(*sql.Tx) error
}

// Open POST /lessons/:lessonId/remote-sessions. Darvoza tartibi: ruxsat → a’zolik (403) → MeshCentral sozlanganligi →
// capability → agent online → lease. MeshCentral chaqiruvlari tranzaksiyadan tashqarida.
func (s *Service) Open(ctx context.Context, a *access.Actor, corr, lessonID, key, deviceID, mode string) (int, *Session, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	action := remoteAction(mode)
	var l struct {
		id, org, site, status string
		room, teacher         *string
	}
	err := sql.ErrNoRows
	if httpx.IsUUID(lessonID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, teacher_user_id, status FROM lessons
			WHERE id = $1 AND organization_id = $2`, lessonID, a.OrganizationID).Scan(&l.id, &l.org, &l.site, &l.room, &l.teacher, &l.status)
	}
	if err == sql.ErrNoRows {
		return 0, nil, access.Deny(ctx, s.DB, a, corr, action, audit.Target{TargetType: "lesson", TargetID: lessonID}, nil)
	}
	if err != nil {
		return 0, nil, err
	}
	if err := access.Require(ctx, s.DB, a, corr, action, lessonTarget(l.org, l.site, l.room, l.teacher),
		audit.Target{TargetType: "lesson", TargetID: l.id}); err != nil {
		return 0, nil, err
	}
	return s.launch(ctx, a, corr, launch{scope: "POST /lessons/" + l.id + "/remote-sessions", key: key,
		input: map[string]any{"deviceId": deviceID, "mode": mode}, mode: mode, org: l.org, site: l.site, room: l.room,
		lessonID: &l.id, deviceID: deviceID,
		precheck: func() error {
			if l.status != "active" {
				return &httpx.APIError{Code: "conflict", Message: "Lesson has ended"}
			}
			member, err := isMember(ctx, s.DB, l.id, deviceID, false)
			if err != nil || member {
				return err
			}
			return access.Deny(ctx, s.DB, a, corr, action, audit.Target{TargetType: "device", TargetID: deviceID}, &l.site)
		},
		recheck: func(tx *sql.Tx) error {
			var status string
			if err := tx.QueryRowContext(ctx, `SELECT status FROM lessons WHERE id = $1 FOR SHARE`, l.id).Scan(&status); err != nil && err != sql.ErrNoRows {
				return err
			}
			if status != "active" {
				return &httpx.APIError{Code: "conflict", Message: "Lesson has ended"}
			}
			// A’zolik qatori commit’gacha qulflangan: qurilma chiqishi shu sessiyani ko‘rib yopadi.
			member, err := isMember(ctx, tx, l.id, deviceID, true)
			if err == nil && !member {
				err = &httpx.APIError{Code: "conflict", Message: "Device has left the lesson"}
			}
			return err
		}})
}

// OpenForDevice POST /devices/:deviceId/remote-sessions: darssiz (admin) sessiya; darvozalar Open bilan bir xil.
func (s *Service) OpenForDevice(ctx context.Context, a *access.Actor, corr, deviceID, key, mode string) (int, *Session, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	action := remoteAction(mode)
	on := audit.Target{TargetType: "device", TargetID: deviceID}
	var d struct {
		id, org, site string
		room          *string
	}
	err := sql.ErrNoRows
	if httpx.IsUUID(deviceID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id FROM devices
			WHERE id = $1 AND organization_id = $2 AND retired_at IS NULL`, deviceID, a.OrganizationID).Scan(&d.id, &d.org, &d.site, &d.room)
	}
	if err == sql.ErrNoRows {
		return 0, nil, access.Deny(ctx, s.DB, a, corr, action, on, nil)
	}
	if err != nil {
		return 0, nil, err
	}
	// Egasi yo‘q: o‘qituvchi o‘z darsi xonasida ham rad etiladi.
	if err := access.Require(ctx, s.DB, a, corr, action, lessonTarget(d.org, d.site, d.room, nil), on); err != nil {
		return 0, nil, err
	}
	return s.launch(ctx, a, corr, launch{scope: "POST /devices/" + d.id + "/remote-sessions", key: key, input: map[string]any{"mode": mode},
		mode: mode, org: d.org, site: d.site, room: d.room, deviceID: d.id,
		// Xona o‘qilgandan keyin ko‘chirilgan/retire bo‘lgan qurilmada sessiya noto‘g‘ri xonaga yozilmaydi.
		recheck: func(tx *sql.Tx) error {
			var room *string
			var retired sql.NullTime
			err := tx.QueryRowContext(ctx, `SELECT room_id, retired_at FROM devices WHERE id = $1 FOR SHARE`, d.id).Scan(&room, &retired)
			if err != nil && err != sql.ErrNoRows {
				return err
			}
			if err == sql.ErrNoRows || retired.Valid || !sameRoom(room, d.room) {
				return &httpx.APIError{Code: "conflict", Message: "Device has left the room"}
			}
			return nil
		}})
}

func sameRoom(a, b *string) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }

// launch umumiy darvozalar: takroriy so‘rov → MeshCentral/capability/agent online → bitta tranzaksiyada qayta tekshiruv, sessiya
// va lease → aktivlashtirish.
func (s *Service) launch(ctx context.Context, a *access.Actor, corr string, p launch) (int, *Session, error) {
	// Takroriy so‘rov darvozadan oldin: sessiyaning joriy holati (ticket saqlanmaydi, javobda ham yo‘q).
	stored, err := idempotency.Replay(ctx, s.DB, a.UserID, p.scope, p.key, p.input)
	if err != nil {
		return 0, nil, err
	}
	if stored != nil {
		view, err := s.settled(ctx, stored.Body)
		return stored.Status, view, err
	}
	if p.precheck != nil {
		if err := p.precheck(); err != nil {
			return 0, nil, err
		}
	}
	device, err := s.reachableDevice(ctx, p.site, p.deviceID)
	if err != nil {
		return 0, nil, err
	}
	var fresh *string
	status, body, err := idempotency.Run(ctx, s.DB, a.UserID, p.scope, p.key, p.input, 201, func(tx *sql.Tx) (any, error) {
		if p.recheck != nil {
			if err := p.recheck(tx); err != nil {
				return nil, err
			}
		}
		// Bog‘lanish tranzaksiyadan oldin o‘qilgan: commit’gacha qulflab qayta tekshiriladi.
		var bound string
		err := tx.QueryRowContext(ctx, `SELECT device_id FROM mesh_bindings WHERE device_id = $1 AND mesh_instance_id = $2
			AND mesh_domain_id = $3 AND mesh_node_id = $4 FOR SHARE`, p.deviceID, device.InstanceID, device.DomainID, device.NodeID).Scan(&bound)
		if err == sql.ErrNoRows {
			return nil, &httpx.APIError{Code: "capability_unavailable", Message: "Device is not bound to MeshCentral"}
		}
		if err != nil {
			return nil, err
		}
		at := s.now()
		var id string
		if err := tx.QueryRowContext(ctx, `INSERT INTO remote_sessions (organization_id, site_id, room_id, lesson_id, device_id,
				actor_user_id, mode, status, opened_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'opening', $8, $9) RETURNING id`,
			p.org, p.site, p.room, p.lessonID, p.deviceID, a.UserID, p.mode, at, at.Add(controlLease)).Scan(&id); err != nil {
			return nil, err
		}
		if p.mode == "control" {
			held, err := TakeControlLease(ctx, tx, p.deviceID, p.org, id, at)
			if err != nil {
				return nil, err
			}
			// Rollback: sessiya ham, idempotency kaliti ham yozilmaydi; MeshCentral’ga murojaat yo‘q.
			if !held {
				return nil, &httpx.APIError{Code: "control_busy"}
			}
		}
		fresh = &id
		return View(ctx, tx, id)
	})
	if err != nil {
		return 0, nil, err
	}
	if fresh == nil {
		view, err := s.settled(ctx, body)
		return status, view, err
	}
	if err := s.activation(ctx, *fresh, p.mode, a.UserID, device, corr); err != nil {
		return 0, nil, err
	}
	view, err := View(ctx, s.DB, *fresh)
	return status, view, err
}

// TakeControlLease qurilmaning control lease’i: bo‘sh yoki muddati o‘tgan bo‘lsa shu sessiyaga o‘tadi (har safar yangi fencing),
// aks holda false. Parallel olishda PK (device_id) to‘qnashuvi commit’gacha kutadi va qayta tekshiriladi.
func TakeControlLease(ctx context.Context, tx *sql.Tx, deviceID, org, sessionID string, at time.Time) (bool, error) {
	var fencing string
	err := tx.QueryRowContext(ctx, `INSERT INTO control_leases (device_id, organization_id, session_id, fencing, acquired_at, expires_at)
		VALUES ($1, $2, $3, nextval('control_fencing_seq'), $4, $5)
		ON CONFLICT (device_id) DO UPDATE SET session_id = excluded.session_id, fencing = excluded.fencing,
			acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
		WHERE control_leases.expires_at <= $4 RETURNING fencing::text`, deviceID, org, sessionID, at, at.Add(controlLease)).Scan(&fencing)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return err == nil, err
}

func isMember(ctx context.Context, q queryer, lessonID, deviceID string, lock bool) (bool, error) {
	query := `SELECT ld.device_id FROM lesson_devices ld JOIN devices d ON d.id = ld.device_id
		WHERE ld.lesson_id = $1 AND ld.device_id = $2 AND ld.released_at IS NULL AND d.retired_at IS NULL`
	if lock {
		query += ` FOR SHARE OF ld`
	}
	var id string
	err := q.QueryRowContext(ctx, query, lessonID, deviceID).Scan(&id)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return err == nil, err
}

// reachableDevice MeshCentral sozlangan, qurilma bog‘langan, Companion rad etmagan va agent online — aks holda xato.
func (s *Service) reachableDevice(ctx context.Context, siteID, deviceID string) (meshcentral.UpstreamRef, error) {
	var ref meshcentral.UpstreamRef
	if s.Gateway == nil {
		return ref, &httpx.APIError{Code: "capability_unavailable", Message: "Remote desktop is not configured"}
	}
	var domain *string
	if err := s.DB.QueryRowContext(ctx, `SELECT mesh_domain_id FROM sites WHERE id = $1`, siteID).Scan(&domain); err != nil {
		return ref, err
	}
	port, scope, err := s.Mesh.Port(siteID, domain)
	if err != nil {
		return ref, err
	}
	err = s.DB.QueryRowContext(ctx, `SELECT mesh_instance_id, mesh_domain_id, mesh_node_id FROM mesh_bindings
		WHERE device_id = $1 AND mesh_instance_id = $2 AND mesh_domain_id = $3`, deviceID, scope.InstanceID, scope.DomainID).
		Scan(&ref.InstanceID, &ref.DomainID, &ref.NodeID)
	if err == sql.ErrNoRows {
		return ref, &httpx.APIError{Code: "capability_unavailable", Message: "Device is not bound to MeshCentral"}
	}
	if err != nil {
		return ref, err
	}
	// Kalit yo‘q — manba MeshAgent, ruxsat; Companion holatni bildirgan bo‘lsa u available bo‘lishi shart.
	var reported bool
	err = s.DB.QueryRowContext(ctx, `SELECT COALESCE(jsonb_typeof(report->'capabilities'->'remote.desktop') NOT IN ('null')
			AND report->'capabilities'->'remote.desktop'->>'state' IS DISTINCT FROM 'available', false)
		FROM device_capabilities WHERE device_id = $1`, deviceID).Scan(&reported)
	if err != nil && err != sql.ErrNoRows {
		return ref, err
	}
	if reported {
		return ref, &httpx.APIError{Code: "capability_unavailable", Message: "Remote desktop is unavailable on this device"}
	}
	snapshots, err := port.ListDevices(ctx, siteID)
	if err != nil {
		return ref, Upstream(err)
	}
	for _, n := range snapshots {
		if n.AgentOnline && n.Upstream.NodeID == ref.NodeID && n.Upstream.DomainID == ref.DomainID {
			return ref, nil
		}
	}
	return ref, &httpx.APIError{Code: "device_offline"}
}

// settled boshqa so‘rov aktivlashtirayotgan bo‘lsa shuni kutadi; natija — sessiyaning joriy holati.
func (s *Service) settled(ctx context.Context, body json.RawMessage) (*Session, error) {
	var stored struct{ ID string }
	if err := json.Unmarshal(body, &stored); err != nil {
		return nil, err
	}
	s.mu.Lock()
	wait := s.activating[stored.ID]
	s.mu.Unlock()
	if wait != nil {
		<-wait
	}
	return View(ctx, s.DB, stored.ID)
}

func (s *Service) activation(ctx context.Context, id, mode, actor string, device meshcentral.UpstreamRef, corr string) error {
	done := make(chan struct{})
	s.mu.Lock()
	if s.activating == nil {
		s.activating = map[string]chan struct{}{}
	}
	s.activating[id] = done
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.activating, id)
		s.mu.Unlock()
		close(done)
	}()
	return s.activate(ctx, id, mode, actor, device, corr)
}

// activate commit’dan keyin: upstream principal → opening→active. Oraliqda yopilgan bo‘lsa principal darhol yopiladi.
func (s *Service) activate(ctx context.Context, id, mode, actor string, device meshcentral.UpstreamRef, corr string) error {
	err := s.Gateway.Open(ctx, gateway.DesktopRequest{SessionID: id, ActorID: actor, Mode: mode,
		InstanceID: device.InstanceID, DomainID: device.DomainID, NodeID: device.NodeID})
	if err != nil {
		// Lease bo‘shaydi va sessiya yopiladi; yarim yaratilgan principal’ni adapter o‘zi qaytaradi.
		if cerr := s.tx(ctx, func(tx *sql.Tx) error {
			_, err := CloseSession(ctx, tx, id, "upstream_failed", s.now(), nil, corr)
			return err
		}); cerr != nil {
			return cerr
		}
		return Upstream(err)
	}
	activated := false
	err = s.tx(ctx, func(tx *sql.Tx) error {
		var r struct {
			org, site, device, mode, actor string
			room, lesson                   *string
		}
		err := tx.QueryRowContext(ctx, `UPDATE remote_sessions SET status = 'active' WHERE id = $1 AND status = 'opening'
			RETURNING organization_id, site_id, room_id, lesson_id, device_id, mode, actor_user_id`, id).
			Scan(&r.org, &r.site, &r.room, &r.lesson, &r.device, &r.mode, &r.actor)
		if err == sql.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		activated = true
		at := s.now()
		// Xonasiz sessiya xona voqeasini yozmaydi (events.room_id NOT NULL).
		if r.room != nil {
			if err := events.Append(ctx, tx, events.Event{OrganizationID: r.org, SiteID: r.site, RoomID: *r.room, LessonID: r.lesson,
				Type: "remote_session.opened", Data: map[string]any{"sessionId": id, "deviceId": r.device, "mode": r.mode}}, at); err != nil {
				return err
			}
			if err := events.Enqueue(ctx, tx, r.org, "notify.rooms", map[string]any{"roomIds": []string{*r.room}}, at); err != nil {
				return err
			}
		}
		return audit.Write(ctx, tx, audit.Entry{OrganizationID: &r.org, SiteID: &r.site, ActorUserID: &r.actor, Action: "remote_session.open",
			TargetType: "remote_session", TargetID: id, Result: "succeeded", Details: map[string]any{"mode": r.mode, "deviceId": r.device}}, corr)
	})
	if err != nil || !activated {
		// DB’da faol bo‘lmagan sessiyaning principal’i tirik qolmaydi (qatorni muddat sweep’i yopadi).
		s.revoke(id)
	}
	return err
}

// revoke xato faqat log’ga: sessiya yopilishi (`remote.revoke` outbox) revoke’ni qayta urinadi.
func (s *Service) revoke(id string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := s.Gateway.Close(ctx, id); err != nil {
		log.Printf("Revoking remote session %s failed; it will be retried", id)
	}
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

type sessionRow struct {
	id, org, site, device, actor, mode, status string
	room, lesson, teacher                      *string
	opened, expires                            time.Time
}

// find topilmagan yoki begona sessiya — bir xil audit qilingan 403.
func (s *Service) find(ctx context.Context, a *access.Actor, corr, id, action string) (*sessionRow, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	var r sessionRow
	err := sql.ErrNoRows
	if httpx.IsUUID(id) {
		err = s.DB.QueryRowContext(ctx, `SELECT s.id, s.organization_id, s.site_id, s.device_id, s.actor_user_id, s.mode, s.status,
				s.room_id, s.lesson_id, l.teacher_user_id, s.opened_at, s.expires_at
			FROM remote_sessions s LEFT JOIN lessons l ON l.id = s.lesson_id WHERE s.id = $1 AND s.organization_id = $2`, id, a.OrganizationID).
			Scan(&r.id, &r.org, &r.site, &r.device, &r.actor, &r.mode, &r.status, &r.room, &r.lesson, &r.teacher, &r.opened, &r.expires)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, action, audit.Target{TargetType: "remote_session", TargetID: id}, nil)
	}
	return &r, err
}

func (r *sessionRow) target() access.Target { return lessonTarget(r.org, r.site, r.room, r.teacher) }

func (r *sessionRow) on() audit.Target {
	return audit.Target{TargetType: "remote_session", TargetID: r.id}
}

// owner ticket va yangilash faqat sessiya egasiga: admin ham boshqaning sessiyasiga kira olmaydi.
func (s *Service) owner(ctx context.Context, a *access.Actor, corr, id string) (*sessionRow, error) {
	r, err := s.find(ctx, a, corr, id, "remote.view")
	if err != nil {
		return nil, err
	}
	action := remoteAction(r.mode)
	if r.actor != a.UserID {
		return nil, access.Deny(ctx, s.DB, a, corr, action, r.on(), &r.site)
	}
	return r, access.Require(ctx, s.DB, a, corr, action, r.target(), r.on())
}

func (s *Service) isOpen(id string) bool { return s.Gateway != nil && s.Gateway.IsOpen(id) }

// Ticket contracts remoteTicketSchema.
type Ticket struct {
	URL       string     `json:"url"`
	ExpiresAt httpx.Time `json:"expiresAt"`
}

func (s *Service) IssueTicket(ctx context.Context, a *access.Actor, corr, id string) (*Ticket, error) {
	r, err := s.owner(ctx, a, corr, id)
	if err != nil {
		return nil, err
	}
	if r.status != "active" || !r.expires.After(s.now()) || !s.isOpen(r.id) {
		return nil, &httpx.APIError{Code: "conflict", Message: "Remote session is not open"}
	}
	url, expires, err := s.Gateway.IssueTicket(r.id)
	if err != nil {
		return nil, err
	}
	return &Ticket{URL: url, ExpiresAt: httpx.Time(expires.UTC().Truncate(time.Millisecond))}, nil
}

// Renew faqat egasi; sessiya va (control) lease birga uzayadi yoki hech biri. Eskirgan fencing, muddati o‘tgan yoki yopilgan
// sessiya — 409.
func (s *Service) Renew(ctx context.Context, a *access.Actor, corr, id string, fencing *string) (*Session, error) {
	r, err := s.owner(ctx, a, corr, id)
	if err != nil {
		return nil, err
	}
	if r.mode == "control" && fencing == nil {
		return nil, httpx.Validation
	}
	// Shlyuzda yo‘q sessiya uzaymaydi: DB’da yopilmay qolgan bo‘lsa ham muddati tugab sweep yopadi.
	if !s.isOpen(r.id) {
		return nil, &httpx.APIError{Code: "conflict", Message: "Remote session is not open"}
	}
	if r.lesson == nil && s.now().Sub(r.opened) >= lessonlessMax {
		return nil, &httpx.APIError{Code: "conflict", Message: "Remote session reached its time limit"}
	}
	var out *Session
	err = s.tx(ctx, func(tx *sql.Tx) error {
		at := s.now()
		until := at.Add(controlLease)
		res, err := tx.ExecContext(ctx, `UPDATE remote_sessions SET expires_at = $2 WHERE id = $1 AND status = 'active' AND expires_at > $3`,
			r.id, until, at)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return &httpx.APIError{Code: "conflict", Message: "Remote session is not open"}
		}
		if r.mode == "control" {
			// numeric bilan solishtiriladi: 19 xonali, bigint’dan katta qiymat ham xatosiz mos kelmaydi.
			res, err := tx.ExecContext(ctx, `UPDATE control_leases SET expires_at = $4 WHERE device_id = $1 AND session_id = $2
				AND fencing = $3::numeric AND expires_at > $5`, r.device, r.id, *fencing, until, at)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n != 1 {
				return &httpx.APIError{Code: "conflict", Message: "Control lease is not held"}
			}
		}
		out, err = View(ctx, tx, r.id)
		return err
	})
	return out, err
}

// manager egasi (`remote.view|control`) yoki remote.manage (admin).
func (s *Service) manager(ctx context.Context, a *access.Actor, corr, id string) (*sessionRow, bool, error) {
	r, err := s.find(ctx, a, corr, id, "remote.manage")
	if err != nil {
		return nil, false, err
	}
	own := r.actor == a.UserID
	action := "remote.manage"
	if own {
		action = remoteAction(r.mode)
	}
	return r, own, access.Require(ctx, s.DB, a, corr, action, r.target(), r.on())
}

// Close DELETE /remote-sessions/:sessionId. Allaqachon yopilgan sessiya o‘zgarmaydi.
func (s *Service) Close(ctx context.Context, a *access.Actor, corr, id string) error {
	r, own, err := s.manager(ctx, a, corr, id)
	if err != nil {
		return err
	}
	reason := "admin"
	if own {
		reason = "teacher"
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := CloseSession(ctx, tx, r.id, reason, s.now(), &a.UserID, corr)
		return err
	})
}

func (s *Service) Get(ctx context.Context, a *access.Actor, corr, id string) (*Session, error) {
	r, _, err := s.manager(ctx, a, corr, id)
	if err != nil {
		return nil, err
	}
	return View(ctx, s.DB, r.id)
}

// CloseEnded shlyuz o‘zi yopgan sessiya (`superseded`, attach xatosi — `upstream_failed`): lease bo‘shaydi, ticket va renew 409.
// Xato faqat log’ga: renew shlyuzni tekshiradi, sessiya muddati tugab yopiladi.
func (s *Service) CloseEnded(sessionID, reason string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := s.tx(ctx, func(tx *sql.Tx) error {
		_, err := CloseSession(ctx, tx, sessionID, reason, s.now(), nil, newUUID())
		return err
	}); err != nil {
		log.Printf("Closing remote session %s (%s) failed: %v", sessionID, reason, err)
	}
}
