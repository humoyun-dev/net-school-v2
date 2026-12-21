// Package archive FILES_DIR va RECORDINGS_DIR arxiv hajmi qoidalari: belgi fayli (`.netschool-archive`), tozalash va yozish
// bir xil himoyadan o‘tadi (apps/hub-go/README.md "Arxiv hajmi belgisi").
package archive

import (
	"context"
	"database/sql"
	"log"
	"os"
	"path/filepath"
	"strings"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

const (
	// Lock Nest recordings.service.ts `lockArchive`: yuklash va tozalash bir-birini kutadi.
	Lock = 7310002
	// Sentinel hajm (volume) ulanganini isbotlaydigan belgi fayli: FILES_DIR va RECORDINGS_DIR ichida.
	Sentinel = ".netschool-archive"
	// Page fayllar va qatorlar sahifasi.
	Page = 500
	// FilesRows va RecordingsRows arxivda fayli bo‘lishi kerak qatorlar (EXISTS ichidagi so‘rov).
	FilesRows      = `SELECT 1 FROM lesson_files WHERE status = 'ready'`
	RecordingsRows = `SELECT 1 FROM lesson_recordings WHERE status IN ('ready', 'deleting')`
)

// Trusted fayl yo‘qligi (ENOENT) "o‘chgan" degani ekanini hal qiladi. Hub arxiv hajmisiz ishga tushsa papka bo‘sh va
// mavjud bo‘ladi (Dockerfile yaratadi): ENOENT ni "o‘chgan" deb o‘qish qatorlarni o‘chiradi, haqiqiy fayllar esa hajmda
// yetim bo‘lib qoladi. Shuning uchun belgi fayli bor bo‘lsa ishoniladi. Belgi yo‘q bo‘lsa: bazada saqlanishi kerak qatorlar
// yo‘q (yangi o‘rnatish) yoki papkada arxiv fayllari bor (haqiqiy hajm) bo‘lsa belgi yoziladi va ishoniladi; qatorlar bor, papka
// bo‘sh bo‘lsa ishonilmaydi va ogohlantirish yoziladi. Belgini egasi qo‘lda ham yozishi mumkin (README).
// rowsQuery: arxivda fayli bo‘lishi kerak qatorlar bormi (EXISTS ichidagi so‘rov).
func Trusted(ctx context.Context, db *sql.DB, name, dir, rowsQuery string) (bool, error) {
	sentinel := filepath.Join(dir, Sentinel)
	if _, err := os.Lstat(sentinel); err == nil {
		return true, nil
	}
	var rows bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (`+rowsQuery+`)`).Scan(&rows); err != nil {
		return false, err
	}
	if rows && !HasFiles(dir) {
		log.Printf("%s: %s papkasida belgi fayli (%s) ham, arxiv fayllari ham yo‘q, lekin bazada qatorlar bor: hajm ulanmagan bo‘lishi mumkin, "+
			"yo‘q fayllar uchun qatorlar o‘chirilmaydi (ulangan hajmga `touch %s/%s` qiling)", name, dir, Sentinel, dir, Sentinel)
		return false, nil
	}
	if info, err := os.Stat(dir); err == nil && info.IsDir() {
		_ = os.WriteFile(sentinel, nil, 0o600) // yozib bo‘lmasa keyingi o‘tishda qayta uriniladi
	}
	return true, nil
}

// Writable arxivga yozishdan oldin: ulanmagan (belgisiz, fayllari yo‘q, lekin qatorlari bor) hajmga yuklangan fayl UUID fayliga
// aylanib, `hasFiles` ni yolg‘on rost qilardi va tozalash bo‘sh hajmga ishonib qolardi. Shuning uchun har yozishdan oldin
// shu tekshiruv: ishonib bo‘lmasa 503 `upstream_unavailable` (Nest’da bunday himoya yo‘q; faqat yozuvlar uchun papka yo‘qligi
// 503). Belgi yo‘q va qatorlar yo‘q (yangi o‘rnatish) bo‘lsa belgi shu yerda yoziladi.
func Writable(ctx context.Context, db *sql.DB, name, dir, rowsQuery string) error {
	trusted, err := Trusted(ctx, db, name, dir, rowsQuery)
	if err != nil {
		return err
	}
	if !trusted {
		return &httpx.APIError{Code: "upstream_unavailable", Message: "File archive unavailable"}
	}
	return nil
}

// HasFiles papkada kamida bitta arxiv fayli (UUID yoki `.upload-<UUID>`) bormi.
func HasFiles(dir string) bool {
	d, err := os.Open(dir)
	if err != nil {
		return false
	}
	defer d.Close()
	for {
		entries, err := d.ReadDir(Page)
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
