package devices

import (
	"context"
	"database/sql"
	"strconv"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
)

const (
	// overlayLeaseSeconds presence.service.ts OVERLAY_LEASE_MS / 1000: lease yangilanmasa overlay o‘zi tushadi (spec §10).
	overlayLeaseSeconds = 120
	heartbeatSeconds    = 10 // domain HEARTBEAT_INTERVAL_MS / 1000
	// showLeaseMS media/livekit.ts SHOW_LEASE_MS.
	showLeaseMS = 30_000
	// recordingLeaseMS contracts RECORDING_LEASE_MS.
	recordingLeaseMS = 20_000
)

// thumbnailDirective domain THUMBNAIL_INTERVAL_MS va THUMBNAIL_MAX_WIDTH.
var thumbnailDirective = Thumbnails{IntervalMs: 1_000, MaxWidth: 480}

type Thumbnails struct {
	IntervalMs int `json:"intervalMs"`
	MaxWidth   int `json:"maxWidth"`
}

// Presence presence.service.ts: heartbeat, capability va helper hisobotlari, helper bloklash holati.
// AgentOnline MeshAgent holati (AgentStatus); nil bo‘lsa `null` — hub bilmaydi (MeshCentral sozlanmagan).
type Presence struct {
	DB               *sql.DB
	Now              func() time.Time
	RecordingEnabled bool
	AgentOnline      func(ctx context.Context, deviceID string) *bool
}

func (p *Presence) now() time.Time {
	if p.Now != nil {
		return p.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

type activeLesson struct {
	lessonID string
	locked   bool
	sequence *string
	show     *string
}

// activeLock `#activeLock`: qurilmaning faol darsi, overlay holati va jonli ko‘rsatuv (yo‘q bo‘lsa nil). Dars yo‘q bo‘lsa
// watched — biror shlyuzdagi admin xona oqimi qurilmani kuzatyaptimi (umumiy thumbnail_watches, thumbnails.Hub.persistWatch).
func (p *Presence) activeLock(ctx context.Context, deviceID string, now time.Time) (*activeLesson, bool, error) {
	var a activeLesson
	var lessonID, showID sql.NullString
	var locked, watched sql.NullBool
	var seq sql.NullInt64
	var seen sql.NullTime
	err := p.DB.QueryRowContext(ctx, `SELECT a.lesson_id, a.overlay_locked, a.overlay_seq, a.show_id, a.show_seen_at,
			CASE WHEN a.lesson_id IS NULL THEN EXISTS (SELECT 1 FROM thumbnail_watches w WHERE w.device_id = $1 AND w.watched_until > $2) END
		FROM (SELECT 1) one LEFT JOIN LATERAL (
			SELECT ld.lesson_id, ld.overlay_locked, ld.overlay_seq, l.show_id, l.show_seen_at
			FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
			WHERE ld.device_id = $1 AND ld.released_at IS NULL AND l.status = 'active' LIMIT 1) a ON true`, deviceID, now).
		Scan(&lessonID, &locked, &seq, &showID, &seen, &watched)
	if err != nil || !lessonID.Valid {
		return nil, watched.Bool, err
	}
	a.lessonID, a.locked = lessonID.String, locked.Bool
	if seq.Valid {
		s := strconv.FormatInt(seq.Int64, 10)
		a.sequence = &s
	}
	// liveShow: o‘qituvchi paneli lease’ni yangilab turgan ko‘rsatuv.
	if showID.Valid && seen.Valid && now.UnixMilli()-seen.Time.UnixMilli() < showLeaseMS {
		a.show = &showID.String
	}
	return &a, false, nil
}

type Overlay struct {
	Locked         bool       `json:"locked"`
	Sequence       *string    `json:"sequence"`
	LeaseExpiresAt httpx.Time `json:"leaseExpiresAt"`
	LeaseSeconds   int        `json:"leaseSeconds"`
}

// RecordingLease `{ ...RECORDING_DIRECTIVE, leaseMs, expiresAt }`.
type RecordingLease struct {
	SegmentSeconds int        `json:"segmentSeconds"`
	FPS            int        `json:"fps"`
	MaxWidth       int        `json:"maxWidth"`
	BitrateKbps    int        `json:"bitrateKbps"`
	LeaseMs        int64      `json:"leaseMs"`
	ExpiresAt      httpx.Time `json:"expiresAt"`
	// Faqat imtihonda: oyna ochilgan payt. Kompyuter har imtihonni shu bo‘yicha alohida bitta faylga yig‘adi.
	StartedAt *httpx.Time `json:"startedAt,omitempty"`
}

type HelpRef struct {
	ID       string     `json:"id"`
	RaisedAt httpx.Time `json:"raisedAt"`
}

type HeartbeatLesson struct {
	ID             string          `json:"id"`
	Overlay        Overlay         `json:"overlay"`
	Thumbnails     Thumbnails      `json:"thumbnails"`
	RecordingLease *RecordingLease `json:"recordingLease,omitempty"`
	HelpRequest    *HelpRef        `json:"helpRequest"`
	Show           *string         `json:"show"`
}

// Heartbeat contracts `heartbeatResponseSchema`; maydon tartibi Nest javobidagidek.
type Heartbeat struct {
	HeartbeatIntervalSeconds int              `json:"heartbeatIntervalSeconds"`
	Lesson                   *HeartbeatLesson `json:"lesson"`
	// Imtihon yozuvi lease’i (darssiz doimiy): admin shu qurilmaga yoqqan bo‘lsa, dars bo‘lmasa ham beriladi.
	RecordingLease *RecordingLease `json:"recordingLease,omitempty"`
	Thumbnails     *Thumbnails     `json:"thumbnails,omitempty"`
	Policy         policy.Hint     `json:"policy"`
}

// Heartbeat POST /device/heartbeat: faol dars va overlay lease’i. Darsda miniatura yo‘riqnomasi `lesson.thumbnails` da,
// darssiz faqat admin kuzatayotgan qurilmaga. visibleRecorder: `?recording=visible-lesson` (indikatorli Companion).
func (p *Presence) Heartbeat(ctx context.Context, device deviceauth.Device, visibleRecorder bool) (*Heartbeat, error) {
	now := p.now()
	if _, err := p.DB.ExecContext(ctx, `UPDATE devices SET last_heartbeat_at = $2 WHERE id = $1`, device.ID, now); err != nil {
		return nil, err
	}
	joined, watched, err := p.activeLock(ctx, device.ID, now)
	if err != nil {
		return nil, err
	}
	out := &Heartbeat{HeartbeatIntervalSeconds: heartbeatSeconds}
	var lessonID *string
	if joined != nil {
		lessonID = &joined.lessonID
		lesson := &HeartbeatLesson{ID: joined.lessonID, Thumbnails: thumbnailDirective, Show: joined.show,
			Overlay: Overlay{Locked: joined.locked, Sequence: joined.sequence, LeaseExpiresAt: httpx.Time(now.Add(overlayLeaseSeconds * time.Second)),
				LeaseSeconds: overlayLeaseSeconds}}
		if visibleRecorder && p.RecordingEnabled {
			if lesson.RecordingLease, err = p.grantRecording(ctx, device.ID, joined.lessonID); err != nil {
				return nil, err
			}
		}
		var help HelpRef
		var raised time.Time
		err := p.DB.QueryRowContext(ctx, `SELECT id, raised_at FROM help_requests WHERE lesson_id = $1 AND device_id = $2 AND cleared_at IS NULL`,
			joined.lessonID, device.ID).Scan(&help.ID, &raised)
		switch {
		case err == nil:
			help.RaisedAt = httpx.Time(raised)
			lesson.HelpRequest = &help
		case err != sql.ErrNoRows:
			return nil, err
		}
		out.Lesson = lesson
	} else if watched {
		out.Thumbnails = &thumbnailDirective
	}
	// Imtihon lease’i darsdan mustaqil: faol dars bo‘lsa ham beriladi (mijoz dars lease’ini afzal ko‘radi).
	if visibleRecorder && p.RecordingEnabled {
		if out.RecordingLease, err = p.examLease(ctx, device.ID, now); err != nil {
			return nil, err
		}
	}
	if out.Policy, err = policy.HintOf(ctx, p.DB, device.OrganizationID, device.SiteID, lessonID); err != nil {
		return nil, err
	}
	return out, nil
}

// examLease ochiq device_recordings oynasi bo‘lsa (admin yoqqan) imtihon lease’i; grant jadvalisiz, har heartbeat’da qayta beriladi.
func (p *Presence) examLease(ctx context.Context, deviceID string, now time.Time) (*RecordingLease, error) {
	var enabledAt time.Time
	switch err := p.DB.QueryRowContext(ctx, `SELECT enabled_at FROM device_recordings WHERE device_id = $1 AND disabled_at IS NULL`, deviceID).Scan(&enabledAt); err {
	case sql.ErrNoRows:
		return nil, nil
	case nil:
		// Bo‘lak darsdagidek 10 s: kompyuter o‘chsa tugamagan bo‘lak yo‘qoladi. Ekran o‘z o‘lchamida, 1080p qutisigacha.
		started := httpx.Time(enabledAt)
		return &RecordingLease{SegmentSeconds: 10, FPS: 2, MaxWidth: 1920, BitrateKbps: 600, LeaseMs: recordingLeaseMS,
			ExpiresAt: httpx.Time(now.Add(recordingLeaseMS * time.Millisecond)), StartedAt: &started}, nil
	default:
		return nil, err
	}
}

// grantRecording `#grantRecording`: faqat tutash ruxsatlar uzaytiriladi, oflayn bo‘shliq bitta ruxsatga qo‘shilib ketmaydi.
func (p *Presence) grantRecording(ctx context.Context, deviceID, lessonID string) (*RecordingLease, error) {
	tx, err := p.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var org, site string
	var end time.Time
	err = tx.QueryRowContext(ctx, `SELECT l.organization_id, l.site_id, l.scheduled_end_at FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
		WHERE ld.device_id = $1 AND l.id = $2 AND ld.released_at IS NULL AND l.status = 'active' AND l.recording_authorized
		FOR UPDATE OF ld`, deviceID, lessonID).Scan(&org, &site, &end)
	now := p.now() // Nest kabi qulfdan keyin: kutilgan vaqt lease’ga qo‘shilmaydi
	if err == sql.ErrNoRows || err == nil && end.UnixMilli() <= now.UnixMilli() {
		return nil, tx.Commit()
	}
	if err != nil {
		return nil, err
	}
	expires := min(now.UnixMilli()+recordingLeaseMS, end.UnixMilli())
	expiresAt := time.UnixMilli(expires).UTC()
	var lastStart, lastExpiry time.Time
	err = tx.QueryRowContext(ctx, `SELECT starts_at, expires_at FROM lesson_recording_grants WHERE lesson_id = $1 AND device_id = $2
		ORDER BY starts_at DESC LIMIT 1`, lessonID, deviceID).Scan(&lastStart, &lastExpiry)
	found := err == nil
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	switch {
	case found && !lastStart.After(now) && !lastExpiry.Before(now):
		_, err = tx.ExecContext(ctx, `UPDATE lesson_recording_grants SET expires_at = $4 WHERE lesson_id = $1 AND device_id = $2 AND starts_at = $3`,
			lessonID, deviceID, lastStart, expiresAt)
	case found && lastStart.After(now):
		// Hub soati orqaga sakrasa ruxsatlar muddati chalkashmasligi uchun kutamiz.
		return nil, tx.Commit()
	default:
		_, err = tx.ExecContext(ctx, `INSERT INTO lesson_recording_grants (organization_id, site_id, lesson_id, device_id, starts_at, expires_at)
			VALUES ($1, $2, $3, $4, $5, $6)`, org, site, lessonID, deviceID, now, expiresAt)
	}
	if err != nil {
		return nil, err
	}
	// RECORDING_DIRECTIVE: ekran o‘z o‘lchamida, 1080p qutisigacha; bo‘lak 10 s, erta tugagan darsda ko‘pi bilan shuncha yo‘qoladi (ADR 0030).
	lease := &RecordingLease{SegmentSeconds: 10, FPS: 2, MaxWidth: 1920, BitrateKbps: 600, LeaseMs: expires - now.UnixMilli(), ExpiresAt: httpx.Time(expiresAt)}
	return lease, tx.Commit()
}

// ReportCapabilities PUT /device/capabilities: har hisobot saqlanadi, audit faqat haqiqiy o‘zgarishda.
func (p *Presence) ReportCapabilities(ctx context.Context, device deviceauth.Device, report *jsonord.Obj, corr string) error {
	now := p.now()
	tx, err := p.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var stored sql.NullString
	err = tx.QueryRowContext(ctx, `SELECT report::text FROM device_capabilities WHERE device_id = $1 FOR UPDATE`, device.ID).Scan(&stored)
	existing := err == nil
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	var before *jsonord.Obj
	if stored.Valid {
		parsed, err := jsonord.Parse([]byte(stored.String))
		if err != nil {
			return err
		}
		before, _ = parsed.(*jsonord.Obj)
	}
	changed, err := changedKeys(before, report)
	if err != nil {
		return err
	}
	if existing && len(changed) == 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE device_capabilities SET reported_at = $2 WHERE device_id = $1`, device.ID, now); err != nil {
			return err
		}
		return tx.Commit()
	}
	raw, err := jsonord.Marshal(report)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO device_capabilities (device_id, organization_id, report, reported_at) VALUES ($1, $2, $3::jsonb, $4)
		ON CONFLICT (device_id) DO UPDATE SET report = EXCLUDED.report, reported_at = EXCLUDED.reported_at`, device.ID, device.OrganizationID, string(raw), now); err != nil {
		return err
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &device.OrganizationID, SiteID: &device.SiteID, Action: "device.capabilities_changed",
		TargetType: "device", TargetID: device.ID, Result: "succeeded", Details: map[string]any{"changed": changed}}, corr); err != nil {
		return err
	}
	return tx.Commit()
}

// ReportHelperStatus PUT /device/helper/status: faqat oxirgisi (qabul vaqti bilan) saqlanadi, audit yozilmaydi.
func (p *Presence) ReportHelperStatus(ctx context.Context, device deviceauth.Device, status *jsonord.Obj) error {
	raw, err := jsonord.Marshal(status)
	if err != nil {
		return err
	}
	_, err = p.DB.ExecContext(ctx, `UPDATE devices SET helper_status = $2::jsonb, helper_status_at = $3 WHERE id = $1 AND retired_at IS NULL`,
		device.ID, string(raw), p.now())
	return err
}

// UpdateHeld NetSchool yangilanishi berilmaydigan qurilma (`t` — software_action_targets): u mijozni qayta ishga tushiradi,
// darsda bloklangan ekran ochilardi, imtihonda yozuv uzilardi. Shu qoida `software` paketida ham.
const UpdateHeld = `(EXISTS (SELECT 1 FROM lesson_devices ld WHERE ld.device_id = t.device_id AND ld.released_at IS NULL) OR ` + ExamOn + `)`

// ExamOn imtihon yozuvi yoqiq qurilma (`t` — software_action_targets).
const ExamOn = `EXISTS (SELECT 1 FROM device_recordings dr WHERE dr.device_id = t.device_id AND dr.disabled_at IS NULL)`

// LockState contracts `helperLockStateSchema`; maydon tartibi Nest `lockStateOf` dagidek.
type LockState struct {
	Locked             bool                   `json:"locked"`
	Sequence           *string                `json:"sequence"`
	LeaseSeconds       int                    `json:"leaseSeconds"`
	Baseline           policy.Revision        `json:"baseline"`
	Lesson             *policy.LessonRevision `json:"lesson"`
	AccountAction      *string                `json:"accountAction"`
	SoftwareAction     *string                `json:"softwareAction"`
	AppBlockSuspension *string                `json:"appBlockSuspension"`
	MeshAgentOnline    *bool                  `json:"meshAgentOnline"`
}

// LockStateOf GET /device/helper/lock-state: faol dars overlay’ining ko‘zgusi, dars yo‘q bo‘lsa ochiq. Holat yaratmaydi va
// presence’ni yangilamaydi.
// Hisob va dastur amalidan faqat eng eski kutilayotgan id: so‘rovlar accounts.Pending va software.Fetch bilan bir xil shartli
// (software `devices` paketini import qiladi, shuning uchun ularni bu yerdan chaqirib bo‘lmaydi).
func (p *Presence) LockStateOf(ctx context.Context, device deviceauth.Device) (*LockState, error) {
	now := p.now()
	active, _, err := p.activeLock(ctx, device.ID, now)
	if err != nil {
		return nil, err
	}
	out := &LockState{LeaseSeconds: overlayLeaseSeconds}
	var lessonID *string
	if active != nil {
		out.Locked, out.Sequence, lessonID = active.locked, active.sequence, &active.lessonID
	}
	hint, err := policy.HintOf(ctx, p.DB, device.OrganizationID, device.SiteID, lessonID)
	if err != nil {
		return nil, err
	}
	out.Baseline, out.Lesson = hint.Baseline, hint.Lesson
	pending := func(query string, args ...any) (*string, error) {
		var id string
		err := p.DB.QueryRowContext(ctx, query, args...).Scan(&id)
		if err == sql.ErrNoRows {
			return nil, nil
		}
		return &id, err
	}
	// accounts.service.ts `pendingAccountActionOf`.
	if out.AccountAction, err = pending(`SELECT a.id FROM account_action_targets t JOIN account_actions a ON a.id = t.action_id
		WHERE t.device_id = $1 AND t.status = 'pending' AND a.expires_at > $2 ORDER BY a.created_at, a.id LIMIT 1`, device.ID, now); err != nil {
		return nil, err
	}
	// rollout.service.ts `pendingSoftwareOf`.
	if out.SoftwareAction, err = pending(`SELECT a.id FROM software_action_targets t JOIN software_actions a ON a.id = t.action_id
		JOIN software_packages p ON p.id = a.package_id
		WHERE t.device_id = $1 AND t.status = 'pending'
		  AND NOT (a.type = 'update' AND `+UpdateHeld+`)
		ORDER BY a.created_at, a.id LIMIT 1`, device.ID); err != nil {
		return nil, err
	}
	// suspension.service.ts `suspensionsOf`: eng kech tugaydigan faol istisno (policy paketi).
	suspension, err := policy.ActiveSuspension(ctx, p.DB, device.ID, now)
	if err != nil {
		return nil, err
	}
	if suspension != nil {
		out.AppBlockSuspension = &suspension.ID
	}
	if p.AgentOnline != nil {
		out.MeshAgentOnline = p.AgentOnline(ctx, device.ID)
	}
	return out, nil
}
