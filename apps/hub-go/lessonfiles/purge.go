package lessonfiles

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/archive"
)

// Purge lesson-files.service.ts `purge`: muddati o‘tgan fayllar va baytlari kelmagan e’lonlar (maintenance ishchisi chaqiradi).
// s nil bo‘lsa (FILES_DIR yo‘q) 0. Hajm ulanmagan bo‘lsa qatorlar o‘chirilmaydi: fayllar hajmda yetim bo‘lib qolardi (arxiv belgisi).
func (s *Store) Purge(ctx context.Context, db *sql.DB, now time.Time) (int, error) {
	if s == nil {
		return 0, nil
	}
	trusted, err := archive.Trusted(ctx, db, "lesson files", s.Dir, archive.FilesRows)
	if err != nil || !trusted {
		return 0, err
	}
	rows, err := db.QueryContext(ctx, `DELETE FROM lesson_files WHERE created_at < $1 OR (status = 'pending' AND created_at < $2) RETURNING id`,
		now.Add(-time.Duration(s.RetentionDays)*24*time.Hour), now.Add(-pendingTTL))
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
