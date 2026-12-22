package campus

// Kampus (maktab) tomoni: campus-sync.worker.ts va campus-link.service.ts. Bitta nusxa — tick’lar parallel emas
// (workers.Campus qulfi); fon yuklashlari tick’dan tashqarida (executor.go).

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
	"github.com/lib/pq"
)

const (
	// SyncPath markazdagi sinxronlash yo‘li.
	SyncPath = "/api/v1/campus/sync"
	// hubVersion apps/api/package.json `version`.
	hubVersion = "0.0.0"
	auditPage  = 500
	// Snapshot chegaralari (campusSnapshotSchema): ortig‘i tashlanadi va last_error’da qayd etiladi.
	maxSites, maxRooms, maxDevices = 100, 2000, 5000
	maxAuditDetails                = 4096
	// maxAnswer markaz javobi: 20 tagacha amal (har biri 64 KiB so‘rovdan).
	maxAnswer = 32 << 20
	// serviceUsername panel va CLI nomi qoidasi (harf yoki raqam bilan boshlanadi) bu nomni hech qachon bermaydi.
	serviceUsername = "_central"
	companionStale  = 30 * time.Second
)

// School kampus hub’ining markaz bilan ishi. Markaz amallari panel chaqiradigan xizmatlarning o‘zi orqali bajariladi.
type School struct {
	db       *sql.DB
	now      func() time.Time
	power    *power.Service
	policy   *policy.Service
	software *software.Service
	keyFile  string
	client   *client
	// Fon yuklashlari: bitta amalga bitta ish, bitta SHA-256 bir vaqtda bir marta.
	ctx     context.Context
	stop    context.CancelFunc
	jobs    sync.Map // amal ID
	fetches sync.Map // sha256 → *sync.Mutex
	wait    sync.WaitGroup
}

// SchoolDeps School bog‘liqliklari; Now nil bo‘lsa soat vaqti.
type SchoolDeps struct {
	DB       *sql.DB
	Now      func() time.Time
	Power    *power.Service
	Policy   *policy.Service
	Software *software.Service
}

func NewSchool(d SchoolDeps, cfg Config) (*School, error) {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	c, err := newClient(cfg.CentralURL, cfg.CA, now)
	if err != nil {
		return nil, err
	}
	s := &School{db: d.DB, now: now, power: d.Power, policy: d.Policy, software: d.Software, keyFile: cfg.KeyFile, client: c}
	s.ctx, s.stop = context.WithCancel(context.Background())
	return s, nil
}

// Close fon yuklashlarini to‘xtatadi va kutadi (keyingi ishga tushishda receipt’dan davom etadi).
func (s *School) Close() {
	s.stop()
	s.wait.Wait()
}

type link struct {
	hubID         string
	serviceUserID sql.NullString
}

// link campus-join API ishlab turganda bajarilishi mumkin: har tick o‘qiladi.
func (s *School) link(ctx context.Context) (*link, error) {
	var l link
	err := s.db.QueryRowContext(ctx, `SELECT hub_id, service_user_id FROM central_link LIMIT 1`).Scan(&l.hubID, &l.serviceUserID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &l, err
}

func (s *School) signer(l *link) (signer, error) {
	key, err := readKey(s.keyFile)
	return signer{hubID: l.hubID, key: key}, err
}

// Tick bitta sinxronlash: "disabled" (join qilinmagan), "ok" yoki "failed" (xato central_link.last_error’da).
func (s *School) Tick(ctx context.Context) (string, error) {
	l, err := s.link(ctx)
	if err != nil {
		return "failed", err
	}
	if l == nil {
		return "disabled", nil
	}
	if err := s.sync(ctx, l); err != nil {
		if _, ferr := s.db.ExecContext(ctx, `UPDATE central_link SET last_error = $1 WHERE id = 1`, err.Error()); ferr != nil {
			log.Printf("campus sync error was not stored: %v", ferr)
		}
		return "failed", err
	}
	return "ok", nil
}

type syncBody struct {
	Snapshot      *snapshot      `json:"snapshot"`
	Audit         []any          `json:"audit"`
	ActionResults []actionResult `json:"actionResults"`
}

func (s *School) sync(ctx context.Context, l *link) error {
	signer, err := s.signer(l)
	if err != nil {
		return err
	}
	if err := s.ensureServiceUser(ctx, l); err != nil {
		return err
	}
	if err := s.refresh(ctx, s.now()); err != nil {
		return err
	}
	results, err := s.unreported(ctx)
	if err != nil {
		return err
	}
	now := s.now()
	snap, notes, err := s.snapshot(ctx, now)
	if err != nil {
		return err
	}
	events, invalid, err := s.auditBatch(ctx)
	if err != nil {
		return err
	}
	if invalid > 0 {
		notes = append(notes, fmt.Sprintf("%d invalid audit rows pending", invalid))
	}
	payload := syncBody{Snapshot: snap, Audit: events, ActionResults: results}
	raw, err := jsonord.Marshal(payload)
	if err != nil {
		return err
	}
	// Markazning sababsiz 400’i o‘rniga: shartnomaga mos kelmaslik last_error’da ko‘rinadi.
	parsed, err := jsonord.Parse(raw)
	if err != nil {
		return err
	}
	if _, ok := parseSync(parsed); !ok {
		return errors.New("sync body does not match the contract")
	}
	// Tana chegaraga sig‘guncha audit partiyasi kichrayadi; kursor faqat yuborilgan qismdan olinadi.
	for len(raw) > MaxSyncBody && len(payload.Audit) > 0 {
		payload.Audit = payload.Audit[:len(payload.Audit)/2]
		if raw, err = jsonord.Marshal(payload); err != nil {
			return err
		}
	}
	if len(raw) > MaxSyncBody {
		return errors.New("snapshot is larger than 8 MiB")
	}
	res, err := s.client.signed(ctx, signer, http.MethodPost, SyncPath, raw)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	text, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer))
	if err != nil {
		return err
	}
	body, parseErr := jsonord.Parse(text)
	ack, actions, ok := parseSyncResult(body)
	if res.StatusCode != http.StatusOK || parseErr != nil || !ok {
		return centralError(res.StatusCode, body)
	}
	ids := make([]string, len(payload.Audit))
	for i, e := range payload.Audit {
		ids[i], _ = e.(*jsonord.Obj).Get("id").(string)
	}
	if (len(ids) == 0) != (ack == nil) || ack != nil && ack.ID != ids[len(ids)-1] {
		return errors.New("unexpected audit acknowledgement")
	}
	if err := s.synced(ctx, l.hubID, now, payload.Audit, ids, strings.Join(notes, "; ")); err != nil {
		return err
	}
	if err := s.reported(ctx, results, s.now()); err != nil {
		return err
	}
	// Har amal alohida: bittasining xatosi boshqasini to‘smaydi; receipt’siz amalni markaz qayta yuboradi.
	for _, a := range actions {
		if err := s.run(ctx, a); err != nil {
			log.Printf("campus action %s failed: %v", a.ID, err)
		}
	}
	return nil
}

func (s *School) synced(ctx context.Context, hubID string, now time.Time, batch []any, ids []string, note string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var at, id, lastError any
	if len(batch) > 0 {
		last := batch[len(batch)-1].(*jsonord.Obj)
		at, id = last.Get("at"), last.Get("id")
	}
	if note != "" {
		lastError = note
	}
	res, err := tx.ExecContext(ctx, `UPDATE central_link SET last_sync_at = $2, last_error = $3,
		audit_cursor_at = coalesce($4::timestamptz, audit_cursor_at), audit_cursor_id = coalesce($5::uuid, audit_cursor_id)
		WHERE id = 1 AND hub_id = $1`, hubID, now, lastError, at, id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 1 && len(ids) > 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE audit_events SET campus_pending = false WHERE id = ANY($1::uuid[])`, pq.Array(ids)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ensureServiceUser 1-bo‘lakda join qilingan kampus: xizmat foydalanuvchisi birinchi tick’da. Tashkilot hali yo‘q —
// keyingi tick’da.
func (s *School) ensureServiceUser(ctx context.Context, l *link) error {
	if l.serviceUserID.Valid {
		return nil
	}
	var organizationID string
	err := s.db.QueryRowContext(ctx, `SELECT id FROM organizations ORDER BY created_at LIMIT 1`).Scan(&organizationID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	userID, err := serviceUser(ctx, tx, organizationID, s.now())
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE central_link SET service_user_id = $1 WHERE id = 1`, userID); err != nil {
		return err
	}
	l.serviceUserID = sql.NullString{String: userID, Valid: true}
	return tx.Commit()
}

// serviceUser campus-executor.service.ts `ensureServiceUser`: parolsiz ('!') va o‘chirilgan (login rad etiladi), kampus
// tashkiloti bo‘yicha IT admin. Bor bo‘lsa o‘shaning id’si.
func serviceUser(ctx context.Context, tx *sql.Tx, organizationID string, now time.Time) (string, error) {
	var userID string
	err := tx.QueryRowContext(ctx, `INSERT INTO users (organization_id, username, display_name, password_hash, disabled_at)
		VALUES ($1, $2, 'Markaziy hub', '!', $3) ON CONFLICT DO NOTHING RETURNING id`, organizationID, serviceUsername, now).Scan(&userID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		err := tx.QueryRowContext(ctx, `SELECT id FROM users WHERE username = $1`, serviceUsername).Scan(&userID)
		return userID, err
	case err != nil:
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO role_assignments (organization_id, user_id, role) VALUES ($1, $2, 'school_admin')`,
		organizationID, userID); err != nil {
		return "", err
	}
	return userID, audit.Write(ctx, tx, audit.Entry{OrganizationID: &organizationID, Action: "campus.service_user_created",
		TargetType: "user", TargetID: userID, Result: "succeeded"}, uuid.New())
}

type snapshot struct {
	HubVersion    string           `json:"hubVersion"`
	TakenAt       string           `json:"takenAt"`
	Sites         []snapshotSite   `json:"sites"`
	Rooms         []snapshotRoom   `json:"rooms"`
	Devices       []snapshotDevice `json:"devices"`
	ActiveLessons int              `json:"activeLessons"`
}

type snapshotSite struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Baseline *baseline `json:"baseline"`
	org      string
}

type baseline struct {
	Version  int          `json:"version"`
	Document *jsonord.Obj `json:"document"`
}

type snapshotRoom struct {
	ID     string `json:"id"`
	SiteID string `json:"siteId"`
	Name   string `json:"name"`
}

type snapshotDevice struct {
	ID            string         `json:"id"`
	SiteID        string         `json:"siteId"`
	RoomID        *string        `json:"roomId"`
	Hostname      string         `json:"hostname"`
	OS            *string        `json:"os"`
	Online        bool           `json:"online"`
	LastSeenAt    *string        `json:"lastSeenAt"`
	HelperVersion *string        `json:"helperVersion"`
	Policy        *policy.Counts `json:"policy"`
}

// clip JS `slice` uzunligida (UTF-16 birliklari) qisqartiradi: markaz chegarasi shu birliklarda.
func clip(s string, max int) string {
	units := 0
	for i, r := range s {
		if units += utf16.RuneLen(r); units > max {
			return s[:i]
		}
	}
	return s
}

func clipped(s sql.NullString, max int) *string {
	if !s.Valid {
		return nil
	}
	v := clip(s.String, max)
	return &v
}

// rows so‘rovning har satri uchun scan.
func (s *School) rows(ctx context.Context, query string, each func(scan func(...any) error) error) error {
	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := each(rows.Scan); err != nil {
			return err
		}
	}
	return rows.Err()
}

// snapshot binolar va xonalar nom tartibida, kompyuterlar eng oxirgi faollari; xona va kompyuter faqat qolgan bino (va
// xona)da bo‘lsa kiradi (markaz boshqasini rad etadi). notes — nima tashlangani.
func (s *School) snapshot(ctx context.Context, now time.Time) (*snapshot, []string, error) {
	out := &snapshot{HubVersion: hubVersion, TakenAt: iso(now), Sites: []snapshotSite{}, Rooms: []snapshotRoom{},
		Devices: []snapshotDevice{}}
	var allSites, allRooms, allDevices int
	sites, rooms := map[string]bool{}, map[string]bool{}
	err := s.rows(ctx, `SELECT id, organization_id, name FROM sites ORDER BY name, id`, func(scan func(...any) error) error {
		var site snapshotSite
		if err := scan(&site.ID, &site.org, &site.Name); err != nil {
			return err
		}
		if allSites++; len(out.Sites) < maxSites {
			site.Name = clip(site.Name, 200)
			sites[site.ID] = true
			out.Sites = append(out.Sites, site)
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	err = s.rows(ctx, `SELECT id, site_id, name FROM rooms ORDER BY name, id`, func(scan func(...any) error) error {
		var room snapshotRoom
		if err := scan(&room.ID, &room.SiteID, &room.Name); err != nil {
			return err
		}
		if allRooms++; sites[room.SiteID] && len(out.Rooms) < maxRooms {
			room.Name = clip(room.Name, 200)
			rooms[room.ID] = true
			out.Rooms = append(out.Rooms, room)
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	bySite := map[string][]string{}
	err = s.rows(ctx, `SELECT d.id, d.site_id, d.room_id, d.hostname, d.last_heartbeat_at, d.helper_status->>'version', c.report->>'os'
		FROM devices d LEFT JOIN device_capabilities c ON c.device_id = d.id WHERE d.retired_at IS NULL
		ORDER BY d.last_heartbeat_at DESC NULLS LAST, d.id`, func(scan func(...any) error) error {
		var d snapshotDevice
		var room, helper, os sql.NullString
		var seen sql.NullTime
		if err := scan(&d.ID, &d.SiteID, &room, &d.Hostname, &seen, &helper, &os); err != nil {
			return err
		}
		allDevices++
		if !sites[d.SiteID] || room.Valid && !rooms[room.String] || len(out.Devices) >= maxDevices {
			return nil
		}
		if room.Valid {
			d.RoomID = &room.String
		}
		if seen.Valid {
			at := iso(seen.Time)
			d.LastSeenAt, d.Online = &at, now.Sub(seen.Time) < companionStale
		}
		d.Hostname, d.OS, d.HelperVersion = clip(d.Hostname, 255), clipped(os, 200), clipped(helper, 100)
		bySite[d.SiteID] = append(bySite[d.SiteID], d.ID)
		out.Devices = append(out.Devices, d)
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts := map[string]policy.Counts{}
	for i := range out.Sites {
		site := &out.Sites[i]
		summary, err := s.policy.BaselineSummary(ctx, site.org, site.ID, bySite[site.ID])
		if err != nil {
			return nil, nil, err
		}
		for id, c := range summary {
			counts[id] = c
		}
		// Bino qatlamining joriy versiyasi — markaz tahriri expectedVersion’i shu.
		version, document, ok, err := s.policy.SiteBaseline(ctx, site.org, site.ID)
		if err != nil {
			return nil, nil, err
		}
		if ok {
			site.Baseline = &baseline{Version: version, Document: document}
		}
	}
	for i := range out.Devices {
		if c, ok := counts[out.Devices[i].ID]; ok {
			out.Devices[i].Policy = &c
		}
	}
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM lessons WHERE status = 'active'`).Scan(&out.ActiveLessons); err != nil {
		return nil, nil, err
	}
	var notes []string
	for _, n := range []struct {
		what        string
		left, limit int
	}{{"sites", allSites - len(out.Sites), maxSites}, {"rooms", allRooms - len(out.Rooms), maxRooms},
		{"devices", allDevices - len(out.Devices), maxDevices}} {
		if n.left > 0 {
			notes = append(notes, fmt.Sprintf("%s left out: %d (snapshot limit %d)", n.what, n.left, n.limit))
		}
	}
	return out, notes, nil
}

func nullable(s sql.NullString, max int) any {
	if !s.Valid {
		return nil
	}
	return clip(s.String, max)
}

// auditBatch tasdiqlanmagan yozuvlar, eskisidan boshlab 500 tagacha. Kursor faqat shu chaqiruv ichida: shartnomaga
// mos kelmagan eski qator navbatda qoladi va keyingilarga to‘sqinlik qilmaydi.
func (s *School) auditBatch(ctx context.Context) (batch []any, invalid int, err error) {
	batch = []any{}
	after := cursor{At: "0001-01-01T00:00:00Z", ID: "00000000-0000-0000-0000-000000000000"}
	for {
		n := 0
		err := func() error {
			rows, err := s.db.QueryContext(ctx, `SELECT id, site_id, actor_user_id, action, target_type, target_id, result, correlation_id,
				details::text, `+utcMicros+` FROM audit_events WHERE campus_pending AND ("at", id) > ($1::timestamptz, $2::uuid)
				ORDER BY "at", id LIMIT $3`, after.At, after.ID, auditPage)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var id, action, result, correlation, details, at string
				var site, actor, targetType, targetID sql.NullString
				if err := rows.Scan(&id, &site, &actor, &action, &targetType, &targetID, &result, &correlation, &details, &at); err != nil {
					return err
				}
				n++
				after = cursor{At: at, ID: id}
				if len(batch) == auditPage {
					continue
				}
				value, err := jsonord.Parse([]byte(details))
				if err != nil {
					return err
				}
				compact, err := jsonord.Marshal(value)
				if err != nil {
					return err
				}
				if _, object := value.(*jsonord.Obj); !object || len(compact) > maxAuditDetails {
					truncated := jsonord.NewObj()
					truncated.Set("truncated", true)
					value = truncated
				}
				// Kampus audit maydonlari cheklanmagan (masalan rad etilgan so‘rov yo‘li): markaz chegarasiga qisqartiriladi.
				event := jsonord.NewObj()
				event.Set("id", id)
				event.Set("siteId", nullable(site, 36))
				event.Set("actorUserId", nullable(actor, 36))
				event.Set("action", clip(action, 100))
				event.Set("targetType", nullable(targetType, 100))
				event.Set("targetId", nullable(targetID, 200))
				event.Set("result", result)
				event.Set("correlationId", clip(correlation, 200))
				event.Set("details", value)
				event.Set("at", at)
				if auditEvent(event) {
					batch = append(batch, event)
				} else {
					invalid++
				}
			}
			return rows.Err()
		}()
		if err != nil {
			return nil, 0, err
		}
		if n < auditPage || len(batch) == auditPage {
			return batch, invalid, nil
		}
	}
}
