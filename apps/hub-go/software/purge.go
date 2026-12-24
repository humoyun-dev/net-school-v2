package software

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"log"
	"os"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
)

// catalog.service.ts `purge` bilan bir xil: kalit, son, muddat va so‘rovlar.
const (
	// packagesLock yuklash va tozalash bir-birini kutadi: fayl nomi SHA-256, qayta yuklangan nusxa eskisi bilan birga o‘chib ketmasin.
	packagesLock = 7310003
	// fileGrace ro‘yxatdan chiqqan fayl shuncha turadi: shu paytda yaratilayotgan amal ko‘rinib ulgurishi va kampus yuklashi uchun.
	fileGrace = 24 * time.Hour
	// releases har platformada 10 ta NetSchool relizi qoladi, ro‘yxatdagilari oldin. Boshqa dasturlar (msi, deb, …) bunga
	// kirmaydi: ularni faqat administrator olib tashlaydi. arch siz eski relizlar (0040 migratsiyasigacha) Windows x64 edi.
	releases = `WITH releases AS (
		SELECT organization_id, sha256, row_number() OVER (PARTITION BY organization_id, os, coalesce(arch, 'amd64')
			ORDER BY bool_or(retired_at IS NULL) DESC, max(created_at) DESC, sha256) > 10 AS old
		FROM software_packages WHERE format = 'nsu' GROUP BY organization_id, os, coalesce(arch, 'amd64'), sha256) `
)

// Purge eski NetSchool relizlari (maintenance ishchisi): avval ro‘yxatdan chiqadi, fayli bir kundan keyin va hech kim yuklab
// olmaydigan bo‘lgach o‘chadi. Qatorlar qoladi: o‘rnatish tarixi ularga bog‘langan. O‘chgan fayllar sonini qaytaradi.
// dir bo‘sh bo‘lsa (PACKAGES_DIR yo‘q) 0.
func Purge(ctx context.Context, db *sql.DB, dir string, now time.Time) (int, error) {
	if dir == "" {
		return 0, nil
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, packagesLock); err != nil {
		return 0, err
	}
	if err := retireOld(ctx, tx, now); err != nil {
		return 0, err
	}
	files, err := unusedFiles(ctx, tx, now.Add(-fileGrace))
	if err != nil {
		return 0, err
	}
	removed := 0
	var failures []error
	for _, sha256 := range files {
		switch err := os.Remove(PackageFile(dir, sha256, "nsu")); {
		case err == nil:
			removed++
			log.Printf("Old release file removed: %s", sha256)
		case !errors.Is(err, fs.ErrNotExist): // qolgan fayllarni to‘xtatmaydi, keyingi o‘tishda qayta uriniladi
			failures = append(failures, err)
		}
	}
	return removed, errors.Join(append(failures, tx.Commit())...)
}

func retireOld(ctx context.Context, tx *sql.Tx, now time.Time) error {
	rows, err := tx.QueryContext(ctx, releases+`UPDATE software_packages p SET retired_at = $1 FROM releases r
		WHERE r.old AND p.organization_id = r.organization_id AND p.sha256 = r.sha256 AND p.format = 'nsu' AND p.retired_at IS NULL
		RETURNING p.id, p.organization_id, p.name, p.version`, now)
	if err != nil {
		return err
	}
	defer rows.Close()
	var retired []audit.Entry
	for rows.Next() {
		var id, org, name, version string
		if err := rows.Scan(&id, &org, &name, &version); err != nil {
			return err
		}
		retired = append(retired, audit.Entry{OrganizationID: &org, Action: "software.package_retire", TargetType: "software_package", TargetID: id,
			Result: "succeeded", Details: map[string]any{"name": name, "version": version, "reason": "old"}})
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, e := range retired {
		if err := audit.Write(ctx, tx, e, correlation()); err != nil {
			return err
		}
	}
	return nil
}

// unusedFiles fayl kerak: ayni fayl biror katalogda bor yoki yaqinda chiqqan; tugamagan tarqatish; kampusga berilgan amal
// (campus/actions.go `Package` sharti).
func unusedFiles(ctx context.Context, tx *sql.Tx, cut time.Time) ([]string, error) {
	rows, err := tx.QueryContext(ctx, releases+`SELECT r.sha256 FROM releases r GROUP BY r.sha256 HAVING bool_and(r.old)
		AND NOT EXISTS (SELECT 1 FROM software_packages p WHERE p.sha256 = r.sha256 AND (p.retired_at IS NULL OR p.retired_at > $1))
		AND NOT EXISTS (SELECT 1 FROM software_actions a JOIN software_packages p ON p.id = a.package_id WHERE p.sha256 = r.sha256
			AND (a.status IN ('running', 'paused')
				OR EXISTS (SELECT 1 FROM software_action_targets t WHERE t.action_id = a.id AND t.status = 'pending')))
		AND NOT EXISTS (SELECT 1 FROM campus_actions c WHERE c.kind = 'software' AND c.payload->'package'->>'sha256' = r.sha256
			AND (c.status IN ('pending', 'delivered') OR c.created_at >= $1))
		ORDER BY r.sha256`, cut)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var sha256 string
		if err := rows.Scan(&sha256); err != nil {
			return nil, err
		}
		out = append(out, sha256)
	}
	return out, rows.Err()
}
