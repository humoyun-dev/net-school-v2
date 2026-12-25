package software

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/lib/pq"
)

const (
	// pilotSize reliz isbotlanmaguncha bir vaqtda shuncha kompyuterdan ortig‘iga berilmaydi; har muvaffaqiyat navbatni kengaytiradi.
	pilotSize = 5
	waveSize  = 50
)

// Releases hub bilan birga keladigan NetSchool relizlari (ADR 0034): papkadagi eng yangi imzoli .nsu katalogga o‘zi qo‘shiladi va
// eski versiyadagi yoqiq, bo‘sh kompyuterlarga o‘zi beriladi. Panelda qo‘lda yuklangan paketga tegmaydi.
type Releases struct {
	Service Service
	Dir     string
	seen    map[string]releaseFile
	stopped map[string]bool // log bir marta yoziladi
}

type releaseFile struct {
	size     int64
	modified time.Time
	ok       bool
	sha256   string
	manifest Manifest
}

// Tick maintenance ishchisidan, daqiqada bir marta.
func (r *Releases) Tick(ctx context.Context, now time.Time) error {
	latest, err := r.scan()
	if err != nil || len(latest) == 0 {
		return err
	}
	s := r.Service
	s.Now = func() time.Time { return now }
	// Baza har amalda foydalanuvchi talab qiladi: tashkilotning eng birinchi faol bosh administratori, auditda `automatic` belgisi bilan.
	rows, err := s.DB.QueryContext(ctx, `SELECT DISTINCT ON (u.organization_id) u.organization_id, u.id FROM users u JOIN role_assignments r ON r.user_id = u.id
		WHERE r.role = 'school_admin' AND r.site_id IS NULL AND u.disabled_at IS NULL ORDER BY u.organization_id, u.created_at, u.id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var admins []*access.Actor
	for rows.Next() {
		a := &access.Actor{Automatic: true}
		if err := rows.Scan(&a.OrganizationID, &a.UserID); err != nil {
			return err
		}
		a.Assignments = []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: a.OrganizationID}}
		admins = append(admins, a)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	var failures []error
	for _, a := range admins {
		for path, rel := range latest {
			failures = append(failures, r.offer(ctx, &s, a, path, rel, now))
		}
	}
	return errors.Join(failures...)
}

// scan har platformaning eng katta tartib raqamli relizi. Fayl faqat o‘zgarganda qayta o‘qiladi (yarim nusxalangani keyin yana ko‘riladi).
func (r *Releases) scan() (map[string]releaseFile, error) {
	paths, err := filepath.Glob(filepath.Join(r.Dir, "*.nsu"))
	if err != nil {
		return nil, err
	}
	seen, best := map[string]releaseFile{}, map[[2]string]string{}
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil {
			log.Printf("Release %s cannot be read: %v", filepath.Base(path), err)
			continue
		}
		rel, known := r.seen[path]
		if !known || rel.size != info.Size() || !rel.modified.Equal(info.ModTime()) {
			rel = releaseFile{size: info.Size(), modified: info.ModTime()}
			if rel.manifest, rel.ok, err = ReadBundle(path, r.Service.Config.UpdateKey); err == nil && rel.ok {
				rel.sha256, err = fileSHA256(path)
			}
			if err != nil {
				log.Printf("Release %s cannot be read: %v", filepath.Base(path), err)
				continue // bitta buzuq fayl qolganlarini to‘smasin
			}
			if rel.ok = rel.ok && rel.size <= r.Service.Config.MaxBytes; !rel.ok {
				log.Printf("Release %s is not signed with the release key, incomplete or too large: ignored", filepath.Base(path))
			}
		}
		seen[path] = rel
		platform := [2]string{rel.manifest.OS, rel.manifest.Arch}
		if rel.ok && (best[platform] == "" || rel.manifest.Sequence > seen[best[platform]].manifest.Sequence) {
			best[platform] = path
		}
	}
	r.seen = seen
	latest := map[string]releaseFile{}
	for _, path := range best {
		latest[path] = seen[path]
	}
	return latest, nil
}

func fileSHA256(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func (r *Releases) offer(ctx context.Context, s *Service, a *access.Actor, path string, rel releaseFile, now time.Time) error {
	corr := correlation()
	id, err := s.listed(ctx, a, corr, path, rel)
	if err != nil || id == "" {
		return err
	}
	// Tarix fayl (SHA-256) bo‘yicha: qayta yuklangan reliz yangidan boshlanmaydi. Paketni olib bir soat jim qolgan kompyuter yiqilgan
	// hisoblanadi; kech kelgan natija hisobni o‘zi to‘g‘rilaydi. Dars va imtihondagi kompyuter kutilmaydi.
	var cancelled bool
	var done, failed, waiting int
	if err := s.DB.QueryRowContext(ctx, `SELECT coalesce(bool_or(a.status IN ('paused', 'cancelled')), false), count(*) FILTER (WHERE t.status = 'done'),
		count(*) FILTER (WHERE t.status = 'failed' AND t.batch IS NOT NULL OR t.status = 'pending' AND t.fetched_at <= $3),
		count(*) FILTER (WHERE t.status = 'pending' AND (t.fetched_at > $3 OR t.fetched_at IS NULL AND t.released_at > $4) AND NOT `+devices.UpdateHeld+`)
		FROM software_actions a JOIN software_packages p ON p.id = a.package_id JOIN software_action_targets t ON t.action_id = a.id
		WHERE p.organization_id = $1 AND p.sha256 = $2`, a.OrganizationID, rel.sha256, now.Add(-resultWait), now.Add(-fetchWait)).
		Scan(&cancelled, &done, &failed, &waiting); err != nil {
		return err
	}
	stopped := cancelled || failed >= done+pilotSize
	key := a.OrganizationID + rel.sha256
	if stopped && !r.stopped[key] {
		log.Printf("NetSchool %s is no longer offered automatically: cancelled=%t done=%d failed=%d", rel.manifest.Version, cancelled, done, failed)
	}
	if r.stopped == nil {
		r.stopped = map[string]bool{}
	}
	r.stopped[key] = stopped
	limit := min(waveSize, pilotSize+done-failed) - waiting
	if stopped || limit <= 0 {
		return nil
	}
	ids, err := s.behind(ctx, a.OrganizationID, rel, limit, now)
	if err != nil || len(ids) == 0 {
		return err
	}
	confirm := len(ids)
	_, _, err = s.Create(ctx, a, corr, "auto-"+uuid.New(), Input{Type: "update", PackageID: id,
		Scope: power.Scope{Kind: "devices", IDs: ids}, BatchSize: waveSize, Confirm: &confirm})
	if err == nil {
		log.Printf("NetSchool %s offered automatically to %d computers", rel.manifest.Version, len(ids))
	}
	return err
}

// listed relizning katalogdagi id’si; yo‘q bo‘lsa qo‘shadi. Administrator katalogdan olib tashlagan reliz qaytarilmaydi (bo‘sh id).
func (s *Service) listed(ctx context.Context, a *access.Actor, corr, path string, rel releaseFile) (string, error) {
	var id string
	var known bool
	if err := s.DB.QueryRowContext(ctx, `SELECT CASE WHEN bool_or(retired_at IS NOT NULL) THEN '' ELSE coalesce(min(id::text), '') END, count(*) > 0
		FROM software_packages WHERE organization_id = $1 AND sha256 = $2`, a.OrganizationID, rel.sha256).Scan(&id, &known); err != nil || known {
		return id, err
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	p, err := s.Upload(ctx, a, corr, Meta{FileName: filepath.Base(path)}, file)
	if err != nil {
		return "", err
	}
	return p.ID, nil
}

// behind eski versiyadagi kompyuterlar: yoqiq, dars va imtihonda emas, boshqa yangilanishni o‘rnatmayapti, shu reliz berilmagan
// (muddati o‘tgani qayta beriladi). `legacy:` belgisini faqat .NET mijoz yuboradi: eski Go mijoz bu paketni o‘rnata olmaydi. O‘chig‘i yoqilgach keyingi o‘tishda tushadi.
func (s *Service) behind(ctx context.Context, organizationID string, rel releaseFile, limit int, now time.Time) ([]string, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT t.id, t.helper_status->>'version' FROM (SELECT d.*, d.id AS device_id FROM devices d) t
		LEFT JOIN device_capabilities c ON c.device_id = t.id
		WHERE t.organization_id = $1 AND t.retired_at IS NULL AND coalesce(t.helper_public_key, '') <> '' AND t.helper_status_at >= $3
		AND t.helper_status->'features' ? 'update' AND t.helper_status->'features' ?| ARRAY['legacy:none', 'legacy:found'] AND c.report->>'os' = ANY($4) AND c.report->>'architecture' = ANY($5)
		AND NOT `+devices.UpdateHeld+`
		AND NOT EXISTS (SELECT 1 FROM software_action_targets x JOIN software_actions a ON a.id = x.action_id JOIN software_packages p ON p.id = a.package_id
			WHERE x.device_id = t.id AND a.type = 'update' AND (x.status = 'pending' OR p.sha256 = $2 AND x.status <> 'expired'))
		ORDER BY t.hostname, t.id`, organizationID, rel.sha256, now.Add(-freshStatus), pq.Array(keysOf(packageOS, rel.manifest.OS)), pq.Array(keysOf(packageArch, rel.manifest.Arch)))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		var version *string
		if err := rows.Scan(&id, &version); err != nil {
			return nil, err
		}
		if version != nil && len(ids) < limit && newer(rel.manifest.Version, *version) {
			ids = append(ids, id)
		}
	}
	return ids, rows.Err()
}

func keysOf(names map[string]string, value string) []string {
	var out []string
	for key, v := range names {
		if v == value {
			out = append(out, key)
		}
	}
	return out
}

// newer X.Y.Z raqam bo‘yicha; boshqa ko‘rinishdagi versiyada (eski relizlar) tartib yo‘q, farq yetarli: eskisini kompyuterning o‘zi rad etadi.
func newer(offered, installed string) bool {
	a, okA := semver(offered)
	b, okB := semver(installed)
	if !okA || !okB {
		return offered != installed
	}
	return slices.Compare(a, b) > 0
}

func semver(version string) ([]int, bool) {
	parts := strings.Split(version, ".")
	out := make([]int, len(parts))
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil {
			return nil, false
		}
		out[i] = n
	}
	return out, len(parts) == 3
}
