// Package lessonfiles darsda fayl tarqatish va o‘quvchi ishini yig‘ish (apps/api/src/modules/lesson-files). Nom hech qayerda yo‘l
// sifatida ishlatilmaydi: fayl diskda `<dir>/<UUID>` nomi bilan, tegishli dars esa bazada.
package lessonfiles

import (
	"context"
	"database/sql"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/archive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/receive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
)

const (
	// deliverTTL fayl yetib borishi uchun buyruq muddati.
	deliverTTL = 600 * time.Second
	// pendingTTL e’lon qilingan, lekin baytlari kelmagan yozuv.
	pendingTTL        = time.Hour
	maxFilesPerLesson = 500
	// Bitta kompyuter omborni to‘ldira olmasin: har darsda shuncha fayl, jami 3 ta eng katta fayl hajmi va bir vaqtda ko‘pi bilan 2 ta
	// yuklanmagan e’lon. O‘quvchi ishlari kvotaning 80%idan oshmaydi — o‘qituvchi materialiga joy qoladi.
	maxSubmissions       = 20
	maxOpenDeclarations  = 2
	submissionQuotaShare = 0.8
)

// Store config.ts `files`: dars fayllari ombori (FILES_DIR). Service’da nil bo‘lsa `capability_unavailable`.
type Store struct {
	Dir           string
	MaxBytes      int64
	QuotaBytes    int64
	RetentionDays int
}

// Service lesson-files.service.ts. Now nil bo‘lsa soat vaqti.
type Service struct {
	DB       *sql.DB
	Now      func() time.Time
	Store    *Store
	Commands *commands.Service
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// File contracts `lessonFileSchema`; maydon tartibi Nest `view` dagidek.
type File struct {
	ID        string     `json:"id"`
	LessonID  string     `json:"lessonId"`
	Kind      string     `json:"kind"`
	Name      string     `json:"name"`
	Size      int64      `json:"size"`
	CreatedAt httpx.Time `json:"createdAt"`
	Hostname  *string    `json:"hostname"`
}

type fileRow struct {
	File
	organizationID, siteID, sha256, status string
	deviceID                               *string
}

const fileColumns = `id, organization_id, site_id, lesson_id, kind, device_id, name, size, sha256, status, created_at`

func scanFile(row interface{ Scan(...any) error }) (*fileRow, error) {
	var f fileRow
	var at time.Time
	if err := row.Scan(&f.ID, &f.organizationID, &f.siteID, &f.LessonID, &f.Kind, &f.deviceID, &f.Name, &f.Size, &f.sha256, &f.status, &at); err != nil {
		return nil, err
	}
	f.CreatedAt = httpx.Time(at)
	return &f, nil
}

type lessonRow struct {
	id, organizationID, siteID, roomID, teacherUserID, status string
}

const lessonColumns = `id, organization_id, site_id, room_id, teacher_user_id, status`

func scanLesson(row interface{ Scan(...any) error }) (*lessonRow, error) {
	var l lessonRow
	return &l, row.Scan(&l.id, &l.organizationID, &l.siteID, &l.roomID, &l.teacherUserID, &l.status)
}

func (l *lessonRow) target() access.Target {
	return access.Target{OrganizationID: l.organizationID, SiteID: &l.siteID, RoomID: l.roomID, OwnerUserID: l.teacherUserID}
}

func (s *Service) store() (*Store, error) {
	if s.Store == nil {
		return nil, &httpx.APIError{Code: "capability_unavailable", Message: "File storage is not configured"}
	}
	return s.Store, nil
}

// lockQuota kvota tekshiruvlari navbatlanadi. `no key update`: audit yozuvlarining tashkilot FK’si kutmaydi (aks holda dars tugashi
// bilan deadlock).
func lockQuota(ctx context.Context, tx *sql.Tx, organizationID string) error {
	var id string
	return tx.QueryRowContext(ctx, `SELECT id FROM organizations WHERE id = $1 FOR NO KEY UPDATE`, organizationID).Scan(&id)
}

// owned dars egasi yoki shu bino admini (buyruq yuborish bilan bir xil doira); topilmagan yoki begona dars bir xil rad etiladi.
func (s *Service) owned(ctx context.Context, a *access.Actor, corr, lessonID string) (*lessonRow, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	on := audit.Target{TargetType: "lesson", TargetID: lessonID}
	var l *lessonRow
	if httpx.IsUUID(lessonID) {
		row, err := scanLesson(s.DB.QueryRowContext(ctx, `SELECT `+lessonColumns+` FROM lessons WHERE id = $1 AND organization_id = $2`, lessonID, a.OrganizationID))
		if err != nil && err != sql.ErrNoRows {
			return nil, err
		}
		if err == nil {
			l = row
		}
	}
	if l == nil {
		return nil, access.Deny(ctx, s.DB, a, corr, "command.issue", on, nil)
	}
	return l, access.Require(ctx, s.DB, a, corr, "command.issue", l.target(), audit.Target{TargetType: "lesson", TargetID: l.id})
}

// Share POST /lessons/:lessonId/files: o‘qituvchi materialni baytlar bilan yuklaydi; har kompyuterga `file.deliver` buyrug‘i.
func (s *Service) Share(ctx context.Context, a *access.Actor, corr, lessonID, name string, body io.Reader) (*File, error) {
	lesson, err := s.owned(ctx, a, corr, lessonID)
	if err != nil {
		return nil, err
	}
	if lesson.status != "active" {
		return nil, &httpx.APIError{Code: "conflict", Message: "Lesson has ended", Reason: "lesson_ended"}
	}
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	if err := archive.Writable(ctx, s.DB, "lesson files", store.Dir, archive.FilesRows); err != nil {
		return nil, err
	}
	id := uuid.New()
	temp := filepath.Join(store.Dir, ".upload-"+id)
	if err := os.MkdirAll(store.Dir, 0o755); err != nil {
		return nil, err
	}
	defer os.Remove(temp)
	got, err := receive.File(body, temp, store.MaxBytes, 0)
	if err != nil {
		return nil, err
	}
	// Tana sekin kelgan bo‘lishi mumkin: DB bosqichi uchun yangi kontekst (httpx.After).
	ctx, cancel := httpx.After(ctx)
	defer cancel()
	if got.TooLarge || got.Size == 0 {
		return nil, &httpx.APIError{Code: "validation_failed", Message: "File is empty or too large"}
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := lockQuota(ctx, tx, lesson.organizationID); err != nil {
		return nil, err
	}
	created, err := s.insert(ctx, tx, store, lesson, insertValues{id: id, kind: "material", name: name, size: got.Size, sha256: got.SHA256, status: "ready"})
	if err != nil {
		return nil, err
	}
	var live string
	if err := tx.QueryRowContext(ctx, `SELECT status FROM lessons WHERE id = $1 FOR SHARE`, lesson.id).Scan(&live); err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	if live != "active" {
		return nil, &httpx.APIError{Code: "conflict", Message: "Lesson has ended", Reason: "lesson_ended"}
	}
	err = s.Commands.Dispatch(ctx, tx, commands.DispatchLesson{ID: lesson.id, OrganizationID: lesson.organizationID, SiteID: lesson.siteID, RoomID: lesson.roomID},
		"file.deliver", map[string]any{"fileId": id, "name": name, "size": got.Size, "sha256": got.SHA256}, a.UserID, deliverTTL)
	if err != nil {
		return nil, err
	}
	org, site := lesson.organizationID, lesson.siteID
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, ActorUserID: &a.UserID, Action: "lesson.file_share",
		TargetType: "lesson", TargetID: lesson.id, Result: "succeeded", Details: map[string]any{"fileId": id, "name": name, "size": got.Size}}, corr); err != nil {
		return nil, err
	}
	if err := os.Rename(temp, filepath.Join(store.Dir, id)); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &created.File, nil
}

type insertValues struct {
	id, kind, name, sha256, status string
	size                           int64
	deviceID                       *string
}

// insert kvota qulf ostida tekshiriladi: parallel yuklashlar uni oshirib yubormaydi.
func (s *Service) insert(ctx context.Context, tx *sql.Tx, store *Store, lesson *lessonRow, v insertValues) (*fileRow, error) {
	var bytes sql.NullInt64
	var materials, mineCount, mineOpen int
	var mineBytes sql.NullInt64
	if err := tx.QueryRowContext(ctx, `SELECT sum(size),
			count(*) FILTER (WHERE lesson_id = $2 AND kind = 'material')::int,
			count(*) FILTER (WHERE $3::uuid IS NOT NULL AND lesson_id = $2 AND device_id = $3)::int,
			count(*) FILTER (WHERE $3::uuid IS NOT NULL AND lesson_id = $2 AND device_id = $3 AND status = 'pending')::int,
			sum(size) FILTER (WHERE $3::uuid IS NOT NULL AND lesson_id = $2 AND device_id = $3)
		FROM lesson_files WHERE organization_id = $1`, lesson.organizationID, lesson.id, v.deviceID).
		Scan(&bytes, &materials, &mineCount, &mineOpen, &mineBytes); err != nil {
		return nil, err
	}
	total := bytes.Int64 + v.size
	var over bool
	if v.kind == "material" {
		over = total > store.QuotaBytes || materials >= maxFilesPerLesson
	} else {
		over = float64(total) > float64(store.QuotaBytes)*submissionQuotaShare || mineCount >= maxSubmissions || mineOpen >= maxOpenDeclarations ||
			mineBytes.Int64+v.size > 3*store.MaxBytes
	}
	if over {
		return nil, &httpx.APIError{Code: "conflict", Message: "File storage quota exceeded", Reason: "quota_exceeded"}
	}
	return scanFile(tx.QueryRowContext(ctx, `INSERT INTO lesson_files (id, organization_id, site_id, lesson_id, kind, device_id, name, size, sha256, status, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING `+fileColumns,
		v.id, lesson.organizationID, lesson.siteID, lesson.id, v.kind, v.deviceID, v.name, v.size, v.sha256, v.status, s.now()))
}

// OfRoom GET /rooms/:roomId/lesson-files: xonaning shu aktyor ko‘ra oladigan oxirgi darsi fayllari (dars tugagach ham).
func (s *Service) OfRoom(ctx context.Context, a *access.Actor, roomID string) (*string, []File, error) {
	if a == nil {
		return nil, nil, access.ErrUnauthenticated
	}
	var lesson *lessonRow
	if httpx.IsUUID(roomID) {
		rows, err := s.DB.QueryContext(ctx, `SELECT `+lessonColumns+` FROM lessons WHERE room_id = $1 AND organization_id = $2 ORDER BY started_at DESC LIMIT 20`, roomID, a.OrganizationID)
		if err != nil {
			return nil, nil, err
		}
		for rows.Next() {
			l, err := scanLesson(rows)
			if err != nil {
				rows.Close()
				return nil, nil, err
			}
			if lesson == nil && access.Authorize(*a, "command.issue", l.target()) {
				lesson = l
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, nil, err
		}
	}
	if lesson == nil {
		return nil, []File{}, nil
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT f.id, f.organization_id, f.site_id, f.lesson_id, f.kind, f.device_id, f.name, f.size, f.sha256, f.status, f.created_at, d.hostname
		FROM lesson_files f LEFT JOIN devices d ON d.id = f.device_id WHERE f.lesson_id = $1 AND f.status = 'ready' ORDER BY f.created_at, f.id`, lesson.id)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	files := []File{}
	for rows.Next() {
		var hostname sql.NullString
		f, err := scanFile(hostnameScanner{rows, &hostname})
		if err != nil {
			return nil, nil, err
		}
		if hostname.Valid {
			f.Hostname = &hostname.String
		}
		files = append(files, f.File)
	}
	return &lesson.id, files, rows.Err()
}

type hostnameScanner struct {
	rows     *sql.Rows
	hostname *sql.NullString
}

func (h hostnameScanner) Scan(dst ...any) error { return h.rows.Scan(append(dst, h.hostname)...) }

// Opened yuklab olinadigan fayl: sarlavhalar uchun nom va hajm, tana — Path.
type Opened struct {
	Name, Path string
	Size       int64
}

func (s *Service) open(f *fileRow) (*Opened, error) {
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	return &Opened{Name: f.Name, Size: f.Size, Path: filepath.Join(store.Dir, f.ID)}, nil
}

// fileOf aktyor tashkilotidagi fayl (readyOnly bo‘lsa faqat tayyor); topilmasa `command.issue` bilan rad etiladi.
func (s *Service) fileOf(ctx context.Context, a *access.Actor, corr, fileID string, readyOnly bool) (*fileRow, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	if httpx.IsUUID(fileID) {
		f, err := scanFile(s.DB.QueryRowContext(ctx, `SELECT `+fileColumns+` FROM lesson_files WHERE id = $1 AND organization_id = $2 AND ($3 = false OR status = 'ready')`,
			fileID, a.OrganizationID, readyOnly))
		if err == nil {
			return f, nil
		}
		if err != sql.ErrNoRows {
			return nil, err
		}
	}
	return nil, access.Deny(ctx, s.DB, a, corr, "command.issue", audit.Target{TargetType: "lesson_file", TargetID: fileID}, nil)
}

// Download GET /lesson-files/:fileId/content.
func (s *Service) Download(ctx context.Context, a *access.Actor, corr, fileID string) (*Opened, error) {
	f, err := s.fileOf(ctx, a, corr, fileID, true)
	if err != nil {
		return nil, err
	}
	if _, err := s.owned(ctx, a, corr, f.LessonID); err != nil {
		return nil, err
	}
	return s.open(f)
}

// Remove DELETE /lesson-files/:fileId.
func (s *Service) Remove(ctx context.Context, a *access.Actor, corr, fileID string) error {
	f, err := s.fileOf(ctx, a, corr, fileID, false)
	if err != nil {
		return err
	}
	if _, err := s.owned(ctx, a, corr, f.LessonID); err != nil {
		return err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM lesson_files WHERE id = $1`, f.ID); err != nil {
		return err
	}
	org, site := f.organizationID, f.siteID
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, ActorUserID: &a.UserID, Action: "lesson.file_delete",
		TargetType: "lesson", TargetID: f.LessonID, Result: "succeeded", Details: map[string]any{"fileId": f.ID, "name": f.Name, "kind": f.Kind}}, corr); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	store, err := s.store()
	if err != nil {
		return err
	}
	os.Remove(filepath.Join(store.Dir, f.ID))
	return nil
}

// activeLesson qurilmaning faol darsi (a’zolik tugamagan) yoki "".
func (s *Service) activeLesson(ctx context.Context, deviceID string) (string, error) {
	var id string
	err := s.DB.QueryRowContext(ctx, `SELECT ld.lesson_id FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
		WHERE ld.device_id = $1 AND ld.released_at IS NULL AND l.status = 'active' LIMIT 1`, deviceID).Scan(&id)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return id, err
}

// DeviceDownload GET /device/files/:fileId: faqat o‘zi qatnashayotgan faol darsning materiali.
func (s *Service) DeviceDownload(ctx context.Context, device deviceauth.Device, fileID string) (*Opened, error) {
	lessonID, err := s.activeLesson(ctx, device.ID)
	if err != nil {
		return nil, err
	}
	denied := &httpx.APIError{Code: "scope_denied"}
	if lessonID == "" || !httpx.IsUUID(fileID) {
		return nil, denied
	}
	f, err := scanFile(s.DB.QueryRowContext(ctx, `SELECT `+fileColumns+` FROM lesson_files WHERE id = $1 AND lesson_id = $2 AND kind = 'material'`, fileID, lessonID))
	if err == sql.ErrNoRows {
		return nil, denied
	}
	if err != nil {
		return nil, err
	}
	return s.open(f)
}

// DeclareInput `declareFileRequestSchema` natijasi. LessonID bo‘sh — eski (dbb4a09) Companion yubormagan.
type DeclareInput struct {
	LessonID, Name, SHA256 string
	Size                   int64
}

// Declared contracts `declareFileResponseSchema`.
type Declared struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

// Declare POST /device/files: qurilma o‘quvchi ishini e’lon qiladi (o‘lcham va SHA-256 bilan); takroriy e’lon o‘sha yozuvni qaytaradi.
func (s *Service) Declare(ctx context.Context, device deviceauth.Device, in DeclareInput) (*Declared, error) {
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	if in.Size > store.MaxBytes {
		return nil, &httpx.APIError{Code: "validation_failed", Message: "File is too large"}
	}
	if err := archive.Writable(ctx, s.DB, "lesson files", store.Dir, archive.FilesRows); err != nil {
		return nil, err
	}
	lessonID := in.LessonID
	if lessonID == "" {
		if lessonID, err = s.activeLesson(ctx, device.ID); err != nil {
			return nil, err
		}
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := lockQuota(ctx, tx, device.OrganizationID); err != nil {
		return nil, err
	}
	lesson, err := requireMember(ctx, tx, device.ID, lessonID)
	if err != nil {
		return nil, err
	}
	var existing, status string
	err = tx.QueryRowContext(ctx, `SELECT id, status FROM lesson_files WHERE lesson_id = $1 AND device_id = $2 AND kind = 'submission' AND name = $3 AND size = $4 AND sha256 = $5
		ORDER BY (status = 'ready') DESC, created_at ASC LIMIT 1 FOR UPDATE`, lesson.id, device.ID, in.Name, in.Size, in.SHA256).Scan(&existing, &status)
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	if err == nil {
		if status == "ready" {
			return &Declared{existing, "ready"}, tx.Commit()
		}
		// Qayta urinishga ham to‘liq yuklash muddati beriladi.
		if _, err := tx.ExecContext(ctx, `UPDATE lesson_files SET created_at = $2 WHERE id = $1`, existing, s.now()); err != nil {
			return nil, err
		}
		return &Declared{existing, "pending"}, tx.Commit()
	}
	deviceID := device.ID
	row, err := s.insert(ctx, tx, store, lesson, insertValues{id: uuid.New(), kind: "submission", name: in.Name, size: in.Size, sha256: in.SHA256, status: "pending", deviceID: &deviceID})
	if err != nil {
		return nil, err
	}
	return &Declared{row.ID, "created"}, tx.Commit()
}

// requireMember dars tugashi bilan bir xil qulf tartibi: avval dars, keyin a’zolik. Ikkalasi ham commit’gacha faol qoladi.
func requireMember(ctx context.Context, tx *sql.Tx, deviceID, lessonID string) (*lessonRow, error) {
	denied := &httpx.APIError{Code: "scope_denied"}
	if !httpx.IsUUID(lessonID) { // Postgres uuid ustuniga yaroqsiz matn 22P02 berardi; Nest’da bunday id e’londa zod’dan o‘tmaydi
		return nil, denied
	}
	lesson, err := scanLesson(tx.QueryRowContext(ctx, `SELECT `+lessonColumns+` FROM lessons WHERE id = $1 AND status = 'active' FOR SHARE`, lessonID))
	if err == sql.ErrNoRows {
		return nil, denied
	}
	if err != nil {
		return nil, err
	}
	var member string
	err = tx.QueryRowContext(ctx, `SELECT device_id FROM lesson_devices WHERE lesson_id = $1 AND device_id = $2 AND released_at IS NULL FOR SHARE`, lessonID, deviceID).Scan(&member)
	if err == sql.ErrNoRows {
		return nil, denied
	}
	return lesson, err
}

// Discard DELETE /device/files/:fileId?lessonId=: qurilma chala e’lonni bekor qiladi. Qayta so‘rov xavfsiz: boshqa qurilmaning yoki
// allaqachon tayyor bo‘lgan fayli o‘chmaydi.
func (s *Service) Discard(ctx context.Context, device deviceauth.Device, lessonID, fileID string) error {
	if !httpx.IsUUID(lessonID) || !httpx.IsUUID(fileID) {
		return &httpx.APIError{Code: "scope_denied"}
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := requireMember(ctx, tx, device.ID, lessonID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM lesson_files WHERE id = $1 AND device_id = $2 AND lesson_id = $3 AND status = 'pending'`, fileID, device.ID, lessonID); err != nil {
		return err
	}
	return tx.Commit()
}

// Receive PUT /device/files/:fileId/content: e’londagi o‘lcham va SHA-256 bilan tekshirib, oqimni diskka yozadi (butun fayl xotiraga
// olinmaydi). length — Content-Length (chunked bo‘lsa -1, rad etiladi).
func (s *Service) Receive(ctx context.Context, device deviceauth.Device, fileID string, length int64, body io.Reader) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	denied := &httpx.APIError{Code: "scope_denied"}
	var file *fileRow
	if httpx.IsUUID(fileID) {
		file, err = scanFile(s.DB.QueryRowContext(ctx, `SELECT `+fileColumns+` FROM lesson_files WHERE id = $1 AND device_id = $2 AND kind = 'submission'`, fileID, device.ID))
		if err != nil && err != sql.ErrNoRows {
			return err
		}
	}
	if file == nil {
		return denied
	}
	active, err := s.activeLesson(ctx, device.ID)
	if err != nil {
		return err
	}
	if active != file.LessonID {
		return denied
	}
	// Uzunlik oldindan aniq bo‘lishi shart (chunked rad etiladi).
	if length != file.Size {
		return &httpx.APIError{Code: "validation_failed", Message: "Size does not match the declaration"}
	}
	if err := archive.Writable(ctx, s.DB, "lesson files", store.Dir, archive.FilesRows); err != nil {
		return err
	}
	if err := os.MkdirAll(store.Dir, 0o755); err != nil {
		return err
	}
	temp := filepath.Join(store.Dir, ".upload-"+uuid.New())
	defer os.Remove(temp)
	got, err := receive.File(body, temp, file.Size, 0)
	if err != nil {
		return err
	}
	ctx, cancel := httpx.After(ctx)
	defer cancel()
	if got.TooLarge || got.Size != file.Size || got.SHA256 != file.sha256 {
		return &httpx.APIError{Code: "validation_failed", Message: "Content does not match the declaration"}
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := requireMember(ctx, tx, device.ID, file.LessonID); err != nil {
		return err
	}
	var done string
	err = tx.QueryRowContext(ctx, `UPDATE lesson_files SET status = 'ready' WHERE id = $1 AND status = 'pending' RETURNING id`, file.ID).Scan(&done)
	if err == sql.ErrNoRows {
		var ready string
		if err := tx.QueryRowContext(ctx, `SELECT id FROM lesson_files WHERE id = $1 AND status = 'ready'`, file.ID).Scan(&ready); err == sql.ErrNoRows {
			return denied
		} else if err != nil {
			return err
		}
		return tx.Commit()
	}
	if err != nil {
		return err
	}
	org, site := file.organizationID, file.siteID
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, Action: "lesson.file_submit", TargetType: "lesson", TargetID: file.LessonID,
		Result: "succeeded", Details: map[string]any{"fileId": file.ID, "deviceId": device.ID, "name": file.Name, "size": file.Size}}, "device-"+uuid.New()); err != nil {
		return err
	}
	if err := os.Rename(temp, filepath.Join(store.Dir, file.ID)); err != nil {
		return err
	}
	return tx.Commit()
}
