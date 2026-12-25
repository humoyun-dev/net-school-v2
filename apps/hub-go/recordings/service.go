// Package recordings ekran yozuvi segmentlari (apps/api/src/modules/recordings). Media baytlari faqat diskda (`<dir>/<UUID>`), bazada
// metadata; audit yozilmaydi (yuklash heartbeat darajasidagi shovqin), faqat admin ko‘rishi auditga tushadi (metadata, baytsiz).
package recordings

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/archive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/collate"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/receive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/lib/pq"
)

const (
	// maxLessons saqlash muddati ichidagi darslar ko‘rsatiladi; bu — xonaga bitta so‘rovda qaytadigan darslarning yuqori chegarasi.
	maxLessons = 200
	// clockSkew qurilma imzosi oynasi bilan bir xil: soati shuncha oldinda yoki orqada bo‘lgan kompyuterning bo‘lagi 403 bilan yo‘qolmasin.
	clockSkew = 30 * time.Second
	// examConfirm contracts `EXAM_CONFIRM_MS`.
	examConfirm = 180 * time.Second
)

// Store config.ts `recordings`: yozuvlar arxivi. CaptureEnabled — RECORDINGS_ENABLED (qurilma segment e’lon qilishi mumkin).
type Store struct {
	Dir             string
	RetentionDays   int
	QuotaBytes      int64
	MaxSegmentBytes int64
	CaptureEnabled  bool
}

// Service recordings.service.ts. Now nil bo‘lsa soat vaqti. Store nil bo‘lsa admin ro‘yxatlari bo‘sh, yuklash `capability_unavailable`.
// MergeDir birlashtirilgan videolarning alohida papkasi (bo‘sh — `<temp>/netschool-merge`): birinchi ishlatishda butunlay tozalanadi.
type Service struct {
	DB       *sql.DB
	Now      func() time.Time
	Store    *Store
	MergeDir string
	diskFree func(dir string) (int64, error) // nil — haqiqiy disk (sinovda almashtiriladi)
	joins    joinCache
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

func (s *Service) store() (*Store, error) {
	if s.Store == nil {
		return nil, &httpx.APIError{Code: "capability_unavailable", Message: "Recording storage is not configured"}
	}
	return s.Store, nil
}

func (s *Service) captureStore() (*Store, error) {
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	if !store.CaptureEnabled {
		return nil, &httpx.APIError{Code: "capability_unavailable", Message: "Recording is disabled"}
	}
	return store, nil
}

// DeclareInput `declareRecordingRequestSchema` natijasi. LessonID bo‘sh ("") — imtihon rejimi (darssiz, captureMode=exam).
type DeclareInput struct {
	LessonID, SHA256 string
	Seq, DurationMs  int64
	Size             int64
	StartedAt        time.Time
}

type queryRower interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type lessonOf struct{ lessonID, organizationID, siteID string }

// authorizedLesson recordings.service.ts `#authorizedLesson`: segment [start, start+durationMs] to‘liq ruxsat oynasida bo‘lishi shart —
// dars (boshlanish, rejalangan tugash, haqiqiy tugash), a’zolik (qo‘shilish, chiqish) va yozuv ruxsati (grant) oralig‘ida, hozirgidan
// keyin emas (clockSkew aniqlikda) va saqlash muddatidan eski emas. Dars holati emas, vaqt oynasi tekshiriladi.
func (s *Service) authorizedLesson(ctx context.Context, q queryRower, deviceID string, lessonID *string, start time.Time, durationMs int64) (*lessonOf, error) {
	end := start.Add(time.Duration(durationMs) * time.Millisecond)
	now := s.now()
	denied := &httpx.APIError{Code: "scope_denied"}
	if lessonID == nil || end.After(now.Add(clockSkew)) {
		return nil, denied
	}
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	if start.Before(now.Add(-time.Duration(store.RetentionDays) * day)) {
		return nil, denied
	}
	var l lessonOf
	err = q.QueryRowContext(ctx, `SELECT l.id, l.organization_id, l.site_id FROM lesson_devices ld
		JOIN lessons l ON l.id = ld.lesson_id
		JOIN lesson_recording_grants g ON g.lesson_id = l.id AND g.device_id = ld.device_id
		WHERE l.id = $1 AND ld.device_id = $2 AND l.recording_authorized = true
		  AND g.starts_at <= $3 AND g.expires_at >= $4
		  AND ld.joined_at <= $3 AND (ld.released_at IS NULL OR ld.released_at >= $4)
		  AND l.started_at <= $3 AND l.scheduled_end_at >= $4 AND (l.ended_at IS NULL OR l.ended_at >= $4)
		LIMIT 1`, *lessonID, deviceID, start, end).Scan(&l.lessonID, &l.organizationID, &l.siteID)
	if err == sql.ErrNoRows {
		return nil, denied
	}
	return &l, err
}

// authorizedDevice imtihon (darssiz) segmenti: boshlanishi qurilmaning device_recordings oynalaridan birida (yopilgan oyna ham: Stop
// paytida ochiq qolgan bo‘lak va navbatdagi bo‘laklar keyin keladi), tugashi hozirgidan oshmaydi (ikkalasi clockSkew aniqlikda) va saqlash
// muddatidan eski emas. org_id/site_id shu oynadan.
func (s *Service) authorizedDevice(ctx context.Context, q queryRower, deviceID string, start time.Time, durationMs int64) (*lessonOf, error) {
	end := start.Add(time.Duration(durationMs) * time.Millisecond)
	now := s.now()
	denied := &httpx.APIError{Code: "scope_denied"}
	if end.After(now.Add(clockSkew)) {
		return nil, denied
	}
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	if start.Before(now.Add(-time.Duration(store.RetentionDays) * day)) {
		return nil, denied
	}
	var l lessonOf // lessonID bo‘sh qoladi (darssiz).
	err = q.QueryRowContext(ctx, `SELECT organization_id, site_id FROM device_recordings
		WHERE device_id = $1 AND enabled_at <= $3 AND (disabled_at IS NULL OR disabled_at >= $2) ORDER BY enabled_at DESC LIMIT 1`, deviceID, start, start.Add(clockSkew)).Scan(&l.organizationID, &l.siteID)
	if err == sql.ErrNoRows {
		return nil, denied
	}
	return &l, err
}

// authorizedSegment darsli bo‘lsa (lessonID != nil) authorizedLesson, aks holda darssiz authorizedDevice.
func (s *Service) authorizedSegment(ctx context.Context, q queryRower, deviceID string, lessonID *string, start time.Time, durationMs int64) (*lessonOf, error) {
	if lessonID == nil {
		return s.authorizedDevice(ctx, q, deviceID, start, durationMs)
	}
	return s.authorizedLesson(ctx, q, deviceID, lessonID, start, durationMs)
}

// Declare POST /device/recordings: qurilma segmentni e’lon qiladi (seq bo‘yicha idempotent); baytlar keyin yuklanadi. Takroriy e’lon
// (ack yo‘qolganda) o‘sha qatorning id’sini qaytaradi.
func (s *Service) Declare(ctx context.Context, device deviceauth.Device, in DeclareInput) (string, error) {
	store, err := s.captureStore()
	if err != nil {
		return "", err
	}
	if in.Size > min(store.MaxSegmentBytes, store.QuotaBytes) {
		return "", &httpx.APIError{Code: "validation_failed", Message: "Segment is too large"}
	}
	var lessonPtr *string
	if in.LessonID != "" {
		lessonPtr = &in.LessonID
	}
	lesson, err := s.authorizedSegment(ctx, s.DB, device.ID, lessonPtr, in.StartedAt, in.DurationMs)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(store.Dir); err != nil {
		if !os.IsNotExist(err) {
			return "", err
		}
		var one int
		switch err := s.DB.QueryRowContext(ctx, `SELECT 1 FROM lesson_recordings LIMIT 1`).Scan(&one); err {
		case nil:
			// Ulanmagan arxiv o‘rniga bo‘sh katalog yaratish pending fayllarning ham hisobini buzadi.
			return "", &httpx.APIError{Code: "upstream_unavailable", Message: "Recording archive unavailable"}
		case sql.ErrNoRows:
			if err := os.MkdirAll(store.Dir, 0o755); err != nil {
				return "", err
			}
		default:
			return "", err
		}
	}
	if err := archive.Writable(ctx, s.DB, "recordings", store.Dir, archive.RecordingsRows); err != nil {
		return "", err
	}
	// Imtihon segmentida lesson_id NULL; idempotentlik qisman unique indeks (device_id, seq) WHERE lesson_id IS NULL bilan.
	var lessonArg any
	if in.LessonID != "" {
		lessonArg = lesson.lessonID
	}
	if _, err := s.DB.ExecContext(ctx, `INSERT INTO lesson_recordings (id, organization_id, site_id, lesson_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11) ON CONFLICT DO NOTHING`,
		uuid.New(), lesson.organizationID, lesson.siteID, lessonArg, device.ID, in.Seq, in.StartedAt, in.DurationMs, in.Size, in.SHA256, s.now()); err != nil {
		return "", err
	}
	var id string
	if in.LessonID != "" {
		err = s.DB.QueryRowContext(ctx, `SELECT id FROM lesson_recordings WHERE lesson_id = $1 AND device_id = $2 AND seq = $3`, lesson.lessonID, device.ID, in.Seq).Scan(&id)
	} else {
		err = s.DB.QueryRowContext(ctx, `SELECT id FROM lesson_recordings WHERE lesson_id IS NULL AND device_id = $1 AND seq = $2`, device.ID, in.Seq).Scan(&id)
	}
	return id, err
}

type recordingRow struct {
	id, organizationID, siteID, deviceID, sha256, status string
	lessonID                                             *string
	seq, durationMs, size                                int64
	startedAt                                            time.Time
}

const recordingColumns = `id, organization_id, site_id, lesson_id, device_id, seq, started_at, duration_ms, size, sha256, status`

func scanRecording(row interface{ Scan(...any) error }) (*recordingRow, error) {
	var r recordingRow
	err := row.Scan(&r.id, &r.organizationID, &r.siteID, &r.lessonID, &r.deviceID, &r.seq, &r.startedAt, &r.durationMs, &r.size, &r.sha256, &r.status)
	return &r, err
}

// Receive PUT /device/recordings/:id/content: e’londagi o‘lcham va SHA-256 bilan tekshirib, oqimni diskka yozadi (butun segment
// xotiraga olinmaydi). length — Content-Length (chunked bo‘lsa -1, rad etiladi).
func (s *Service) Receive(ctx context.Context, device deviceauth.Device, id string, length int64, body io.Reader) error {
	store, err := s.captureStore()
	if err != nil {
		return err
	}
	var row *recordingRow
	if httpx.IsUUID(id) {
		row, err = scanRecording(s.DB.QueryRowContext(ctx, `SELECT `+recordingColumns+` FROM lesson_recordings WHERE id = $1 AND device_id = $2`, id, device.ID))
		if err != nil && err != sql.ErrNoRows {
			return err
		}
	}
	if row == nil || err == sql.ErrNoRows {
		return &httpx.APIError{Code: "scope_denied"}
	}
	if _, err := s.authorizedSegment(ctx, s.DB, device.ID, row.lessonID, row.startedAt, row.durationMs); err != nil {
		return err
	}
	if row.status == "ready" {
		return nil
	}
	if row.status != "pending" {
		return &httpx.APIError{Code: "upstream_unavailable"}
	}
	// Uzunlik oldindan aniq bo‘lishi shart (chunked rad etiladi).
	if length != row.size {
		return &httpx.APIError{Code: "validation_failed", Message: "Size does not match the declaration"}
	}
	if _, err := os.Stat(store.Dir); err != nil {
		return &httpx.APIError{Code: "upstream_unavailable", Message: "Recording archive unavailable"}
	}
	if err := archive.Writable(ctx, s.DB, "recordings", store.Dir, archive.RecordingsRows); err != nil {
		return err
	}
	temp := filepath.Join(store.Dir, ".upload-"+uuid.New())
	defer os.Remove(temp)
	got, err := receive.File(body, temp, row.size, 0)
	if err != nil {
		return err
	}
	// Tana sekin kelgan bo‘lishi mumkin: DB bosqichi uchun yangi kontekst (httpx.After).
	ctx, cancel := httpx.After(ctx)
	defer cancel()
	if got.TooLarge || got.Size != row.size || got.SHA256 != row.sha256 {
		return &httpx.APIError{Code: "validation_failed", Message: "Content does not match the declaration"}
	}
	// Kvota bu yerda hisoblanmaydi (har yuklashda butun jadval yig‘indisi bo‘lardi): uni shu qulf ostida har daqiqalik Purge ushlaydi.
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, archive.Lock); err != nil {
		return err
	}
	var status string
	err = tx.QueryRowContext(ctx, `SELECT status FROM lesson_recordings WHERE id = $1 FOR UPDATE`, id).Scan(&status)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if status == "ready" {
		return tx.Commit()
	}
	if status != "pending" {
		return &httpx.APIError{Code: "upstream_unavailable", Message: "Recording declaration expired"}
	}
	if _, err := s.authorizedSegment(ctx, tx, device.ID, row.lessonID, row.startedAt, row.durationMs); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE lesson_recordings SET status = 'ready' WHERE id = $1`, id); err != nil {
		return err
	}
	if err := os.Rename(temp, filepath.Join(store.Dir, id)); err != nil {
		return err
	}
	return tx.Commit()
}

// Segment contracts `recordingSegmentSchema`.
type Segment struct {
	ID         string     `json:"id"`
	Seq        int64      `json:"seq"`
	StartedAt  httpx.Time `json:"startedAt"`
	DurationMs int64      `json:"durationMs"`
	Size       int64      `json:"size"`
}

// RecordedDevice lessonRecordingsSchema dagi yozuvi bor kompyuter.
type RecordedDevice struct {
	DeviceID string  `json:"deviceId"`
	Hostname *string `json:"hostname"`
}

// LessonRecordings contracts `lessonRecordingsSchema`.
type LessonRecordings struct {
	LessonID  string           `json:"lessonId"`
	Title     *string          `json:"title"`
	StartedAt httpx.Time       `json:"startedAt"`
	EndedAt   *httpx.Time      `json:"endedAt"`
	Devices   []RecordedDevice `json:"devices"`
}

// OfRoom GET /rooms/:roomId/recordings: xonaning oxirgi darslari va har birida kamida bitta tayyor bo‘lagi bor kompyuterlar. Faqat admin.
func (s *Service) OfRoom(ctx context.Context, a *access.Actor, corr, roomID string) ([]LessonRecordings, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	on := audit.Target{TargetType: "room", TargetID: roomID}
	var site string
	err := sql.ErrNoRows
	if httpx.IsUUID(roomID) {
		err = s.DB.QueryRowContext(ctx, `SELECT site_id FROM rooms WHERE id = $1 AND organization_id = $2`, roomID, a.OrganizationID).Scan(&site)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, "recording.view", on, nil)
	}
	if err != nil {
		return nil, err
	}
	if err := access.Require(ctx, s.DB, a, corr, "recording.view", access.Target{OrganizationID: a.OrganizationID, SiteID: &site}, on); err != nil {
		return nil, err
	}
	out := []LessonRecordings{}
	if s.Store == nil {
		return out, nil
	}
	since := s.now().Add(-time.Duration(s.Store.RetentionDays) * day)
	rows, err := s.DB.QueryContext(ctx, `SELECT id, title, started_at, ended_at FROM lessons WHERE room_id = $1 AND organization_id = $2 AND started_at >= $3
		ORDER BY started_at DESC LIMIT $4`, roomID, a.OrganizationID, since, maxLessons)
	if err != nil {
		return nil, err
	}
	type lesson struct {
		id      string
		title   sql.NullString
		started time.Time
		ended   sql.NullTime
	}
	var recent []lesson
	for rows.Next() {
		var l lesson
		if err := rows.Scan(&l.id, &l.title, &l.started, &l.ended); err != nil {
			rows.Close()
			return nil, err
		}
		recent = append(recent, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(recent) == 0 {
		return out, err
	}
	ids := make([]string, len(recent))
	for i, l := range recent {
		ids[i] = l.id
	}
	pairs, err := s.DB.QueryContext(ctx, `SELECT r.lesson_id, r.device_id, d.hostname FROM lesson_recordings r LEFT JOIN devices d ON d.id = r.device_id
		WHERE r.lesson_id = ANY($1::uuid[]) AND r.status = 'ready' GROUP BY r.lesson_id, r.device_id, d.hostname ORDER BY min(r.seq), r.device_id`, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer pairs.Close()
	recorded := map[string][]RecordedDevice{}
	for pairs.Next() {
		var lesson string
		var d RecordedDevice
		if err := pairs.Scan(&lesson, &d.DeviceID, &d.Hostname); err != nil {
			return nil, err
		}
		recorded[lesson] = append(recorded[lesson], d)
	}
	if err := pairs.Err(); err != nil {
		return nil, err
	}
	// `.sort((a, b) => (a.hostname ?? a.deviceId).localeCompare(b.hostname ?? b.deviceId))`: barqaror tartiblash.
	name := func(d RecordedDevice) string {
		if d.Hostname != nil {
			return *d.Hostname
		}
		return d.DeviceID
	}
	for _, l := range recent {
		devices := recorded[l.id]
		if len(devices) == 0 {
			continue
		}
		slices.SortStableFunc(devices, func(a, b RecordedDevice) int { return collate.Compare(name(a), name(b)) })
		item := LessonRecordings{LessonID: l.id, StartedAt: httpx.Time(l.started), Devices: devices}
		if l.title.Valid {
			item.Title = &l.title.String
		}
		if l.ended.Valid {
			t := httpx.Time(l.ended.Time)
			item.EndedAt = &t
		}
		out = append(out, item)
	}
	return out, nil
}

// DeviceSegment contracts `deviceRecordingsSchema` bo‘lagi: darsdagi va darssiz.
type DeviceSegment struct {
	Segment
	LessonID *string `json:"lessonId"`
}

// DeviceRecordings contracts `deviceRecordingsSchema`.
type DeviceRecordings struct {
	DeviceID string          `json:"deviceId"`
	Hostname *string         `json:"hostname"`
	Segments []DeviceSegment `json:"segments"`
}

// OfDevice GET /devices/:deviceId/recordings?from=&to=: bitta kompyuterning [from, to) oralig‘idagi tayyor bo‘laklari, vaqt tartibida. Faqat admin.
func (s *Service) OfDevice(ctx context.Context, a *access.Actor, corr, deviceID string, from, to time.Time) (*DeviceRecordings, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	on := audit.Target{TargetType: "device", TargetID: deviceID}
	var site string
	var hostname *string
	err := sql.ErrNoRows
	if httpx.IsUUID(deviceID) {
		err = s.DB.QueryRowContext(ctx, `SELECT site_id, hostname FROM devices WHERE id = $1 AND organization_id = $2`, deviceID, a.OrganizationID).Scan(&site, &hostname)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, "recording.view", on, nil)
	}
	if err != nil {
		return nil, err
	}
	if err := access.Require(ctx, s.DB, a, corr, "recording.view", access.Target{OrganizationID: a.OrganizationID, SiteID: &site}, on); err != nil {
		return nil, err
	}
	out := &DeviceRecordings{DeviceID: deviceID, Hostname: hostname, Segments: []DeviceSegment{}}
	if s.Store == nil {
		return out, nil
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, seq, started_at, duration_ms, size, lesson_id FROM lesson_recordings
		WHERE device_id = $1 AND organization_id = $2 AND status = 'ready' AND started_at >= $3 AND started_at < $4 ORDER BY started_at, seq`,
		deviceID, a.OrganizationID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r DeviceSegment
		var started time.Time
		if err := rows.Scan(&r.ID, &r.Seq, &started, &r.DurationMs, &r.Size, &r.LessonID); err != nil {
			return nil, err
		}
		r.StartedAt = httpx.Time(started)
		out.Segments = append(out.Segments, r)
	}
	return out, rows.Err()
}

// Opened yuklab olinadigan segment: nom (kengaytma sarlavha baytlaridan), hajm va yo‘l.
type Opened struct {
	Name, Path string
	Size       int64
}

// View GET /recordings/:id/content: admin ko‘rishi/yuklab olishi: audit (metadata, baytsiz) va oqim.
func (s *Service) View(ctx context.Context, a *access.Actor, corr, id string) (*Opened, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	on := audit.Target{TargetType: "recording", TargetID: id}
	var rec *recordingRow
	var hostname, title sql.NullString
	if httpx.IsUUID(id) {
		// Darssiz bo‘lak ham ko‘riladi.
		row, err := scanRecordingJoined(s.DB.QueryRowContext(ctx, `SELECT r.id, r.organization_id, r.site_id, r.lesson_id, r.device_id, r.seq, r.started_at, r.duration_ms, r.size, r.sha256, r.status, d.hostname, l.title
			FROM lesson_recordings r LEFT JOIN devices d ON d.id = r.device_id LEFT JOIN lessons l ON l.id = r.lesson_id
			WHERE r.id = $1 AND r.organization_id = $2 AND r.status = 'ready'`, id, a.OrganizationID), &hostname, &title)
		if err != nil && err != sql.ErrNoRows {
			return nil, err
		}
		if err == nil {
			rec = row
		}
	}
	if rec == nil {
		return nil, access.Deny(ctx, s.DB, a, corr, "recording.view", on, nil)
	}
	if err := access.Require(ctx, s.DB, a, corr, "recording.view", access.Target{OrganizationID: rec.organizationID, SiteID: &rec.siteID}, on); err != nil {
		return nil, err
	}
	// Audit faqat haqiqiy oqim berilsa yoziladi; fayl yo‘q bo‘lsa yo‘l oshkor qilinmaydi.
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(store.Dir, rec.id)
	if _, err := os.Stat(path); err != nil {
		return nil, &httpx.APIError{Code: "not_found"}
	}
	org, site := rec.organizationID, rec.siteID
	details := map[string]any{"recordingId": rec.id, "lessonId": rec.lessonID, "deviceId": rec.deviceID, "seq": rec.seq}
	if err := audit.Write(ctx, s.DB, audit.Entry{OrganizationID: &org, SiteID: &site, ActorUserID: &a.UserID, Action: "recording.view",
		TargetType: "recording", TargetID: rec.id, Result: "succeeded", Details: details}, corr); err != nil {
		return nil, err
	}
	// `[hostname ?? deviceId, title ?? lessonId, seq].filter((p) => p !== null).join('-')`
	parts := []string{rec.deviceID}
	if hostname.Valid {
		parts[0] = hostname.String
	}
	switch {
	case title.Valid:
		parts = append(parts, title.String)
	case rec.lessonID != nil:
		parts = append(parts, *rec.lessonID)
	}
	parts = append(parts, fmt.Sprint(rec.seq))
	name := ""
	for i, p := range parts {
		if i > 0 {
			name += "-"
		}
		name += p
	}
	return &Opened{Name: name + "." + extensionOf(path), Size: rec.size, Path: path}, nil
}

func scanRecordingJoined(row *sql.Row, hostname, title *sql.NullString) (*recordingRow, error) {
	var r recordingRow
	err := row.Scan(&r.id, &r.organizationID, &r.siteID, &r.lessonID, &r.deviceID, &r.seq, &r.startedAt, &r.durationMs, &r.size, &r.sha256, &r.status, hostname, title)
	return &r, err
}

// extensionOf segment turi sarlavha baytlaridan: ISO-BMFF `ftyp` (.NET yozuvchisi, H.264/MP4) — mp4, EBML (WebM) va boshqasi — webm
// (Nest’dagi yagona nom). Bazada tur ustuni yo‘q, shuning uchun yuklab olishda aniqlanadi.
func extensionOf(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return "webm"
	}
	defer f.Close()
	head := make([]byte, 12)
	n, _ := io.ReadFull(f, head)
	return Kind(head[:n]).Extension
}

// ExamInput `examRecordingRequestSchema` natijasi.
type ExamInput struct {
	Scope   power.Scope
	Enabled bool
	Confirm *int
}

// ExamResult contracts `examRecordingResultSchema`.
type ExamResult struct {
	Enabled bool `json:"enabled"`
	Devices int  `json:"devices"`
}

// SetExam POST /exam-recordings: admin qamrovga imtihon yozuvini yoqadi/o‘chiradi. Ruxsat va qurilmalar power moduli bilan
// (power.manage), ko‘p qurilmada tasdiq soni (409) power/software kabi. Yoqish yangi oyna ochadi (ochig‘i borida tegilmaydi: enabled_at
// surilsa undan oldingi yuklanmagan bo‘laklar rad etilardi), o‘chirish oynani yopadi, lekin o‘chirmaydi (authorizedDevice).
func (s *Service) SetExam(ctx context.Context, a *access.Actor, corr string, in ExamInput) (*ExamResult, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	sites, err := power.Authorize(ctx, s.DB, a, corr, "power.manage", in.Scope, audit.Target{TargetType: "recording_scope", TargetID: in.Scope.Kind})
	if err != nil {
		return nil, err
	}
	if in.Enabled {
		if _, err := s.captureStore(); err != nil {
			return nil, err
		}
	}
	found, err := power.Resolve(ctx, s.DB, a.OrganizationID, in.Scope)
	if err != nil {
		return nil, err
	}
	if err := power.RequireConfirmation(len(found), in.Confirm); err != nil {
		return nil, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	ids := make([]string, len(found))
	for i, d := range found {
		ids[i] = d.ID
	}
	// Bir vaqtda bosgan ikki admin (yoki hisobdan chiqarish) navbat bilan o‘tadi; id tartibi — o‘zaro qulflanib qolmaslik uchun.
	if _, err := tx.ExecContext(ctx, `SELECT 1 FROM devices WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, pq.Array(ids)); err != nil {
		return nil, err
	}
	now := s.now() // qulfdan keyin: navbatdagi o‘chirish oynani ochilishidan oldingi vaqt bilan yopmasin
	if in.Enabled {
		// Konflikt — oyna shu millisekundda ochilib yopilgan: qayta ochiladi.
		if _, err := tx.ExecContext(ctx, `INSERT INTO device_recordings (device_id, organization_id, site_id, enabled_at, enabled_by)
			SELECT d.id, d.organization_id, d.site_id, $2, $3 FROM devices d WHERE d.id = ANY($1::uuid[]) AND d.retired_at IS NULL
				AND NOT EXISTS (SELECT 1 FROM device_recordings w WHERE w.device_id = d.id AND w.disabled_at IS NULL)
			ON CONFLICT (device_id, enabled_at) DO UPDATE SET disabled_at = NULL, enabled_by = EXCLUDED.enabled_by`,
			pq.Array(ids), now, a.UserID); err != nil {
			return nil, err
		}
	} else if _, err := tx.ExecContext(ctx, `UPDATE device_recordings SET disabled_at = $3
		WHERE organization_id = $1 AND device_id = ANY($2::uuid[]) AND disabled_at IS NULL`, a.OrganizationID, pq.Array(ids), now); err != nil {
		return nil, err
	}
	entry := audit.Entry{OrganizationID: &a.OrganizationID, ActorUserID: &a.UserID, Action: "recording.exam", TargetType: "recording_scope",
		TargetID: in.Scope.Kind, Result: "succeeded", Details: a.Stamp(map[string]any{"enabled": in.Enabled, "scope": in.Scope.Summary(), "deviceCount": len(found)})}
	if len(sites) == 1 {
		entry.SiteID = &sites[0]
	}
	if err := audit.Write(ctx, tx, entry, corr); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &ExamResult{Enabled: in.Enabled, Devices: len(found)}, nil
}

// ExamDevice contracts `examRecordingDeviceSchema`. State — hubga haqiqatan video kelyaptimi (qurilma onlaynligi isbot emas).
type ExamDevice struct {
	DeviceID  string     `json:"deviceId"`
	Hostname  *string    `json:"hostname"`
	SiteID    string     `json:"siteId"`
	EnabledAt httpx.Time `json:"enabledAt"`
	State     string     `json:"state"`
}

// ExamList contracts `examRecordingListSchema`.
type ExamList struct {
	Devices []ExamDevice `json:"devices"`
	Exams   []Exam       `json:"exams"`
}

// Exam contracts `examSchema`: bitta imtihon (yoqilganidan to‘xtatilguncha) va undagi videolar.
type Exam struct {
	StartedAt httpx.Time  `json:"startedAt"`
	EndedAt   *httpx.Time `json:"endedAt"`
	Devices   []ExamVideo `json:"devices"`
}

// ExamVideo kompyuterning shu imtihondagi birinchi va oxirgi lahzasi.
type ExamVideo struct {
	DeviceID string     `json:"deviceId"`
	Hostname *string    `json:"hostname"`
	From     httpx.Time `json:"from"`
	To       httpx.Time `json:"to"`
}

// ExamRecordings GET /exam-recordings: hozir imtihon yozuvi yoqilgan qurilmalar (ruxsat power.manage, power.List kabi filtr)
// va videosi bor imtihonlar (recording.view).
func (s *Service) ExamRecordings(ctx context.Context, a *access.Actor) (*ExamList, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	out := &ExamList{Devices: []ExamDevice{}, Exams: []Exam{}}
	visible, all := power.VisibleSites(*a)
	if !all && len(visible) == 0 {
		return out, nil
	}
	// Oxirgi bo‘lak har kompyuter uchun (device_id, started_at) indeksidan bitta qator. Uzilishdan keyin zaxira eskisidan boshlab keladi: bo‘lak
	// eski bo‘lsa ham hozir qabul qilingan (created_at) bo‘lsa video kelmoqda.
	query, args := `SELECT dr.device_id, d.hostname, dr.site_id, dr.enabled_at, (
			SELECT GREATEST(r.started_at + r.duration_ms * interval '1 millisecond', r.created_at) FROM lesson_recordings r
			WHERE r.device_id = dr.device_id AND r.status = 'ready' AND r.started_at >= dr.enabled_at ORDER BY r.started_at DESC LIMIT 1)
		FROM device_recordings dr JOIN devices d ON d.id = dr.device_id
		WHERE dr.organization_id = $1 AND dr.disabled_at IS NULL AND d.retired_at IS NULL`, []any{a.OrganizationID}
	if !all {
		query += ` AND dr.site_id = ANY($2::uuid[])`
		args = append(args, pq.Array(visible))
	}
	query += ` ORDER BY d.hostname, dr.device_id`
	rows, err := s.DB.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	confirmed := s.now().Add(-examConfirm)
	for rows.Next() {
		var e ExamDevice
		var enabledAt time.Time
		var lastEnd sql.NullTime
		if err := rows.Scan(&e.DeviceID, &e.Hostname, &e.SiteID, &enabledAt, &lastEnd); err != nil {
			return nil, err
		}
		e.EnabledAt = httpx.Time(enabledAt)
		switch {
		case lastEnd.Valid && !lastEnd.Time.Before(confirmed):
			e.State = "recording"
		case !enabledAt.Before(confirmed):
			e.State = "starting"
		default:
			e.State = "silent"
		}
		// SQL filtri ustidan ikkinchi himoya (power.List `manageable` kabi).
		if access.Authorize(*a, "power.manage", access.Target{OrganizationID: a.OrganizationID, SiteID: &e.SiteID}) {
			out.Devices = append(out.Devices, e)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out.Exams, err = s.exams(ctx, a, visible, all)
	return out, err
}

// exams videosi bor imtihonlar, yangisi birinchi. Birga yoqilgan kompyuterlarda enabled_at bir xil: ular bitta imtihon. Kompyuterning
// birinchi va oxirgi bo‘lagi (device_id, started_at) indeksidan bittadan qator. Boshi, qabuldagidek (authorizedDevice), clockSkew gacha
// oldin bo‘lishi mumkin, lekin oldingi imtihonga tegishli bo‘lsa emas.
func (s *Service) exams(ctx context.Context, a *access.Actor, visible []string, all bool) ([]Exam, error) {
	const piece = `FROM lesson_recordings r WHERE r.device_id = dr.device_id AND r.status = 'ready' AND r.lesson_id IS NULL
		AND r.started_at >= dr.enabled_at - interval '30 seconds'
		AND r.started_at > COALESCE((SELECT max(p.disabled_at) FROM device_recordings p WHERE p.device_id = dr.device_id AND p.enabled_at < dr.enabled_at), '-infinity')
		AND (dr.disabled_at IS NULL OR r.started_at <= dr.disabled_at) ORDER BY r.started_at`
	query, args := `SELECT dr.enabled_at, dr.disabled_at, dr.device_id, d.hostname, dr.site_id, f.at, l.at
		FROM device_recordings dr JOIN devices d ON d.id = dr.device_id
		CROSS JOIN LATERAL (SELECT r.started_at AS at `+piece+` LIMIT 1) f
		CROSS JOIN LATERAL (SELECT r.started_at + r.duration_ms * interval '1 millisecond' AS at `+piece+` DESC LIMIT 1) l
		WHERE dr.organization_id = $1`, []any{a.OrganizationID}
	if !all {
		query += ` AND dr.site_id = ANY($2::uuid[])`
		args = append(args, pq.Array(visible))
	}
	rows, err := s.DB.QueryContext(ctx, query+` ORDER BY dr.enabled_at DESC, d.hostname, dr.device_id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Exam{}
	for rows.Next() {
		var started, from, to time.Time
		var ended sql.NullTime
		var v ExamVideo
		var site string
		if err := rows.Scan(&started, &ended, &v.DeviceID, &v.Hostname, &site, &from, &to); err != nil {
			return nil, err
		}
		if !access.Authorize(*a, "recording.view", access.Target{OrganizationID: a.OrganizationID, SiteID: &site}) {
			continue
		}
		v.From, v.To = httpx.Time(from), httpx.Time(to)
		var end *httpx.Time
		if ended.Valid {
			end = (*httpx.Time)(&ended.Time)
		}
		if n := len(out); n > 0 && time.Time(out[n-1].StartedAt).Equal(started) {
			// Kompyuterlar alohida to‘xtatilgan bo‘lsa imtihon oxirgisi bilan tugaydi.
			last := &out[n-1]
			last.Devices = append(last.Devices, v)
			if end == nil || last.EndedAt != nil && time.Time(*end).After(time.Time(*last.EndedAt)) {
				last.EndedAt = end
			}
			continue
		}
		out = append(out, Exam{StartedAt: httpx.Time(started), EndedAt: end, Devices: []ExamVideo{v}})
	}
	return out, rows.Err()
}
