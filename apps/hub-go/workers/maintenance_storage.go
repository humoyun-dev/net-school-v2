package workers

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/lib/pq"
)

const (
	// pendingTTL: baytlari kelmagan e‘lon va uzilgan yuklashning vaqtinchalik fayli shuncha vaqtdan keyin o‘chadi.
	pendingTTL  = time.Hour
	archivePage = 500
	// archiveLock Nest recordings.service.ts `lockArchive`: yuklash va tozalash bir-birini kutadi (Nest hali yuklashni qabul qiladi).
	archiveLock = 7310002
	// archiveSentinel hajm (volume) ulanganini isbotlaydigan belgi fayli: FILES_DIR va RECORDINGS_DIR ichida.
	archiveSentinel = ".netschool-archive"
)

// archiveTrusted fayl yo‘qligi (ENOENT) "o‘chgan" degani ekanini hal qiladi. Hub arxiv hajmisiz ishga tushsa papka bo‘sh va
// mavjud bo‘ladi (Dockerfile yaratadi): ENOENT ni "o‘chgan" deb o‘qish qatorlarni o‘chiradi, haqiqiy fayllar esa hajmda
// yetim bo‘lib qoladi. Shuning uchun belgi fayli bor bo‘lsa ishoniladi. Belgi yo‘q bo‘lsa: bazada saqlanishi kerak qatorlar
// yo‘q (yangi o‘rnatish) yoki papkada arxiv fayllari bor (haqiqiy hajm) bo‘lsa belgi yoziladi va ishoniladi; qatorlar bor, papka
// bo‘sh bo‘lsa ishonilmaydi va ogohlantirish yoziladi. Belgini egasi qo‘lda ham yozishi mumkin (README).
// rowsQuery: arxivda fayli bo‘lishi kerak qatorlar bormi (EXISTS ichidagi so‘rov).
func archiveTrusted(ctx context.Context, db *sql.DB, name, dir, rowsQuery string) (bool, error) {
	sentinel := filepath.Join(dir, archiveSentinel)
	if _, err := os.Lstat(sentinel); err == nil {
		return true, nil
	}
	var rows bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (`+rowsQuery+`)`).Scan(&rows); err != nil {
		return false, err
	}
	if rows && !hasArchiveFiles(dir) {
		log.Printf("%s: %s papkasida belgi fayli (%s) ham, arxiv fayllari ham yo‘q, lekin bazada qatorlar bor: hajm ulanmagan bo‘lishi mumkin, "+
			"yo‘q fayllar uchun qatorlar o‘chirilmaydi (ulangan hajmga `touch %s/%s` qiling)", name, dir, archiveSentinel, dir, archiveSentinel)
		return false, nil
	}
	if info, err := os.Stat(dir); err == nil && info.IsDir() {
		_ = os.WriteFile(sentinel, nil, 0o600) // yozib bo‘lmasa keyingi o‘tishda qayta uriniladi
	}
	return true, nil
}

// hasArchiveFiles papkada kamida bitta arxiv fayli (UUID yoki `.upload-<UUID>`) bormi.
func hasArchiveFiles(dir string) bool {
	d, err := os.Open(dir)
	if err != nil {
		return false
	}
	defer d.Close()
	for {
		entries, err := d.ReadDir(archivePage)
		for _, e := range entries {
			name := strings.TrimPrefix(e.Name(), ".upload-")
			if e.Type().IsRegular() && httpx.IsUUID(name) {
				return true
			}
		}
		if err != nil {
			return false
		}
	}
}

// FilesStore dars fayllari (FILES_DIR, FILES_RETENTION_DAYS).
type FilesStore struct {
	Dir           string
	RetentionDays int
}

// purge lesson-files.service.ts `purge`: muddati o‘tgan fayllar va baytlari kelmagan e‘lonlar. store nil bo‘lsa (FILES_DIR yo‘q) 0.
func (s *FilesStore) purge(ctx context.Context, db *sql.DB, now time.Time) (int, error) {
	if s == nil {
		return 0, nil
	}
	// Hajm ulanmagan bo‘lsa qatorlar o‘chirilmaydi: fayllar hajmda yetim bo‘lib qolardi (arxiv belgisi).
	trusted, err := archiveTrusted(ctx, db, "lesson files", s.Dir, `SELECT 1 FROM lesson_files WHERE status = 'ready'`)
	if err != nil || !trusted {
		return 0, err
	}
	rows, err := db.QueryContext(ctx, `DELETE FROM lesson_files WHERE created_at < $1 OR (status = 'pending' AND created_at < $2) RETURNING id`,
		now.Add(-time.Duration(s.RetentionDays)*day), now.Add(-pendingTTL))
	if err != nil {
		return 0, err
	}
	var removed []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return 0, err
		}
		removed = append(removed, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	// Xato qolgan fayllarni to‘xtatmaydi (qatorlar allaqachon o‘chgan): hammasi urinib ko‘riladi, xatolar birlashtiriladi.
	var failures []error
	for _, id := range removed {
		if err := os.Remove(filepath.Join(s.Dir, id)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			failures = append(failures, err)
		}
	}
	return len(removed), errors.Join(failures...)
}

// RecordingsStore ekran yozuvi arxivi (RECORDINGS_DIR, RECORDINGS_RETENTION_DAYS, RECORDINGS_QUOTA_BYTES).
type RecordingsStore struct {
	Dir           string
	RetentionDays int
	QuotaBytes    int64
}

// purge recordings.service.ts `purge`: avval o‘chirish niyati commit qilinadi (arxiv qulfi ostida). Fayl yo‘qolgani
// tasdiqlanmaguncha qator va hajm qoladi. store nil bo‘lsa 0.
func (s *RecordingsStore) purge(ctx context.Context, db *sql.DB, now time.Time, scanArchive bool) (int, error) {
	if s == nil {
		return 0, nil
	}
	retention := time.Duration(s.RetentionDays) * day
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, archiveLock); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM lesson_recording_grants WHERE expires_at < $1`, now.Add(-retention)); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE lesson_recordings SET status = 'deleting'
		WHERE started_at < $1 OR (status = 'pending' AND created_at < $2)`, now.Add(-retention), now.Add(-pendingTTL)); err != nil {
		return 0, err
	}
	if err := s.queueOverQuota(ctx, tx); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	trusted, err := archiveTrusted(ctx, db, "recordings", s.Dir, `SELECT 1 FROM lesson_recordings WHERE status IN ('ready', 'deleting')`)
	if err != nil {
		return 0, err
	}
	removed, err := s.drain(ctx, db, trusted)
	if err != nil {
		return removed, err
	}
	orphans := 0
	if scanArchive {
		if orphans, err = s.reconcile(ctx, db, now, retention); err != nil {
			return removed, err
		}
	}
	log.Printf("recordings purge: checkedAt=%s removed=%d orphans=%d", iso(now), removed, orphans)
	return removed + orphans, nil
}

// queueOverQuota yangisidan boshlab sig‘adigan bo‘laklar qoladi. ID ro‘yxati bazadan chiqmaydi.
func (s *RecordingsStore) queueOverQuota(ctx context.Context, tx *sql.Tx) error {
	var ready, total int64
	if err := tx.QueryRowContext(ctx, `SELECT coalesce(sum(size) FILTER (WHERE status = 'ready'), 0), coalesce(sum(size), 0)
		FROM lesson_recordings WHERE status IN ('ready', 'deleting')`).Scan(&ready, &total); err != nil {
		return err
	}
	if total <= s.QuotaBytes || ready <= s.QuotaBytes {
		return nil
	}
	_, err := tx.ExecContext(ctx, `UPDATE lesson_recordings SET status = 'deleting' WHERE id IN (
		SELECT id FROM (SELECT id, sum(size) OVER (ORDER BY created_at DESC, id DESC) AS bytes FROM lesson_recordings WHERE status = 'ready') ranked
		WHERE bytes > $1)`, s.QuotaBytes)
	return err
}

// drain `deleting` qatorlarini sahifalab o‘chiradi. Katalog ulanmagan bo‘lsa ENOENT faylning o‘chganini isbotlamaydi:
// qator qoladi va keyingi tick qayta urinadi.
func (s *RecordingsStore) drain(ctx context.Context, db *sql.DB, trusted bool) (int, error) {
	after, removed := "", 0
	for {
		rows, err := db.QueryContext(ctx, `SELECT id FROM lesson_recordings WHERE status = 'deleting' AND ($1 = '' OR id > $1::uuid) ORDER BY id LIMIT $2`, after, archivePage)
		if err != nil {
			return removed, err
		}
		var queued []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return removed, err
			}
			queued = append(queued, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return removed, err
		}
		for _, id := range queued {
			done, err := s.removeOne(ctx, db, id, trusted)
			if err != nil {
				return removed, err
			}
			if done {
				removed++
			}
		}
		if len(queued) < archivePage {
			return removed, nil
		}
		after = queued[len(queued)-1]
	}
}

func (s *RecordingsStore) removeOne(ctx context.Context, db *sql.DB, id string, trusted bool) (bool, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var locked string
	err = tx.QueryRowContext(ctx, `SELECT id FROM lesson_recordings WHERE id = $1 AND status = 'deleting' FOR UPDATE`, id).Scan(&locked)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// Node `rm(path)` katalogni o‘chirmaydi (EISDIR), Go `os.Remove` bo‘sh katalogni o‘chiradi: fayl bo‘lmagan nom qayta uriniladi.
	path := filepath.Join(s.Dir, id)
	if info, statErr := os.Lstat(path); statErr == nil && info.IsDir() {
		log.Printf("recordings purge: %s will be retried: is a directory", id)
		return false, nil
	}
	err = os.Remove(path)
	if err != nil {
		missing := errors.Is(err, fs.ErrNotExist)
		if info, statErr := os.Stat(s.Dir); !missing || statErr != nil || !info.IsDir() || !trusted {
			if trusted || !missing { // ishonchsiz arxivda ogohlantirish o‘tishga bir marta (archiveTrusted)
				log.Printf("recordings purge: %s will be retried: %v", id, err)
			}
			return false, nil
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM lesson_recordings WHERE id = $1 AND status = 'deleting'`, id); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

// reconcile eski versiya qatorsiz qoldirgan UUID fayllari va uzilgan yuklashning vaqtinchalik fayllari.
func (s *RecordingsStore) reconcile(ctx context.Context, db *sql.DB, now time.Time, retention time.Duration) (int, error) {
	dir, err := os.Open(s.Dir)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer dir.Close()
	removed := 0
	for {
		entries, readErr := dir.ReadDir(archivePage)
		var batch []string
		for _, e := range entries {
			name := e.Name()
			if e.Type().IsRegular() && (httpx.IsUUID(name) || (strings.HasPrefix(name, ".upload-") && httpx.IsUUID(name[len(".upload-"):]))) {
				batch = append(batch, name)
			}
		}
		if len(batch) > 0 {
			n, err := s.removeOrphans(ctx, db, batch, now, retention)
			removed += n
			if err != nil {
				return removed, err
			}
		}
		if readErr != nil {
			return removed, nonEOF(readErr)
		}
	}
}

func nonEOF(err error) error {
	if errors.Is(err, io.EOF) {
		return nil
	}
	return err
}

func (s *RecordingsStore) removeOrphans(ctx context.Context, db *sql.DB, batch []string, now time.Time, retention time.Duration) (int, error) {
	var ids []string
	for _, name := range batch {
		if httpx.IsUUID(name) {
			ids = append(ids, name)
		}
	}
	known := map[string]bool{}
	if len(ids) > 0 {
		rows, err := db.QueryContext(ctx, `SELECT id FROM lesson_recordings WHERE id = ANY($1::uuid[])`, pq.Array(ids))
		if err != nil {
			return 0, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return 0, err
			}
			known[id] = true
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return 0, err
		}
	}
	removed := 0
	for _, name := range batch {
		if known[name] {
			continue
		}
		temp := strings.HasPrefix(name, ".upload-")
		path := filepath.Join(s.Dir, name)
		info, err := os.Stat(path)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				log.Printf("recordings purge: %s will be retried: %v", name, err)
			}
			continue
		}
		if !temp {
			log.Printf("recordings purge: orphan %s", name)
		}
		limit := retention
		if temp {
			limit = pendingTTL
		}
		if now.Sub(info.ModTime()) < limit {
			continue
		}
		if err := os.Remove(path); err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				log.Printf("recordings purge: %s will be retried: %v", name, err)
			}
			continue
		}
		removed++
	}
	return removed, nil
}
