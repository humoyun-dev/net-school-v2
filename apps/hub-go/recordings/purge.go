package recordings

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
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/archive"
	"github.com/lib/pq"
)

const (
	day = 24 * time.Hour
	// pendingTTL e’lon qilingan, lekin baytlari kelmagan segment va uzilgan yuklashning vaqtinchalik fayli shuncha vaqtdan keyin o‘chadi.
	pendingTTL = time.Hour
)

// iso `Date.toISOString()` (log).
func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// purge recordings.service.ts `purge`: avval o‘chirish niyati commit qilinadi (arxiv qulfi ostida). Fayl yo‘qolgani
// tasdiqlanmaguncha qator va hajm qoladi. store nil bo‘lsa 0.
func (s *Store) Purge(ctx context.Context, db *sql.DB, now time.Time, scanArchive bool) (int, error) {
	if s == nil {
		return 0, nil
	}
	retention := time.Duration(s.RetentionDays) * day
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, archive.Lock); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM lesson_recording_grants WHERE expires_at < $1`, now.Add(-retention)); err != nil {
		return 0, err
	}
	// Saqlash muddatidan eski bo‘lak baribir rad etiladi, yopilgan imtihon oynasi endi kerak emas.
	if _, err := tx.ExecContext(ctx, `DELETE FROM device_recordings WHERE disabled_at < $1`, now.Add(-retention)); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE lesson_recordings SET status = 'deleting'
		WHERE started_at < $1 OR (status = 'pending' AND created_at < $2)`, now.Add(-retention), now.Add(-pendingTTL)); err != nil {
		return 0, err
	}
	if err := queueOverQuota(ctx, tx, s.QuotaBytes); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	trusted, err := archive.Trusted(ctx, db, "recordings", s.Dir, archive.RecordingsRows)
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

// queueOverQuota recordings.service.ts `#queueOverQuota`: tayyor bo‘laklar hajmi limitdan oshsa yangisidan boshlab sig‘adiganlari
// qoladi, qolgani `deleting` (ID ro‘yxati bazadan chiqmaydi).
func queueOverQuota(ctx context.Context, tx *sql.Tx, limit int64) error {
	var ready int64
	if err := tx.QueryRowContext(ctx, `SELECT coalesce(sum(size), 0) FROM lesson_recordings WHERE status = 'ready'`).Scan(&ready); err != nil || ready <= limit {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE lesson_recordings SET status = 'deleting' WHERE id IN (
		SELECT id FROM (SELECT id, sum(size) OVER (ORDER BY created_at DESC, id DESC) AS bytes FROM lesson_recordings WHERE status = 'ready') ranked
		WHERE bytes > $1)`, limit)
	return err
}

// drain `deleting` qatorlarini sahifalab o‘chiradi. Katalog ulanmagan bo‘lsa ENOENT faylning o‘chganini isbotlamaydi:
// qator qoladi va keyingi tick qayta urinadi.
func (s *Store) drain(ctx context.Context, db *sql.DB, trusted bool) (int, error) {
	after, removed := "", 0
	for {
		rows, err := db.QueryContext(ctx, `SELECT id FROM lesson_recordings WHERE status = 'deleting' AND ($1 = '' OR id > $1::uuid) ORDER BY id LIMIT $2`, after, archive.Page)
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
		if len(queued) < archive.Page {
			return removed, nil
		}
		after = queued[len(queued)-1]
	}
}

func (s *Store) removeOne(ctx context.Context, db *sql.DB, id string, trusted bool) (bool, error) {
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
func (s *Store) reconcile(ctx context.Context, db *sql.DB, now time.Time, retention time.Duration) (int, error) {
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
		entries, readErr := dir.ReadDir(archive.Page)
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

func (s *Store) removeOrphans(ctx context.Context, db *sql.DB, batch []string, now time.Time, retention time.Duration) (int, error) {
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
