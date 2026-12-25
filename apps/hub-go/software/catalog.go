// Package software markaziy dastur katalogi va bosqichma-bosqich o‘rnatish (apps/api/src/modules/software, P2g):
// paket yuklash, preview, partiyalar, helper yo‘llari va vaqtga bog‘liq o‘tishlar. Buyruqni helper bajaradi; hubda
// ixtiyoriy skript ishga tushirilmaydi.
package software

import (
	"bytes"
	"context"
	"database/sql"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/receive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
)

// Config paket ombori (PACKAGES_DIR va boshqalar); nil — ombor sozlanmagan.
type Config struct {
	Dir      string
	MaxBytes int64
	// Publishers ruxsat berilgan Authenticode thumbprintlari (kichik harf).
	Publishers []string
	// UpdateKey reliz ochiq kaliti (base64 Ed25519); bo‘sh — .nsu qabul qilinmaydi.
	UpdateKey string
	// ReleasesDir hub bilan birga keladigan .nsu relizlari (Releases); bo‘sh — avtomatik yangilanish yo‘q.
	ReleasesDir string
}

// Service Now nil bo‘lsa soat vaqti.
type Service struct {
	DB     *sql.DB
	Now    func() time.Time
	Config *Config
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Sarlavha tekshiruvi (imzoni helper tekshiradi; bu yerda noto‘g‘ri fayl katalogga kirmaydi) va mo‘ljallangan OS.
var magic = map[string]struct {
	head      []byte
	os, label string
}{
	"msi": {[]byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}, "windows", "Windows Installer"},
	"deb": {[]byte("!<arch>\n"), "linux", "Debian"},
	"rpm": {[]byte{0xed, 0xab, 0xee, 0xdb}, "linux", "RPM"},
	"pkg": {[]byte("xar!"), "darwin", "macOS installer"},
}

const magicMax = 8

var extension = regexp.MustCompile(`\.(msi|nsu|deb|rpm|pkg)$`)

// FormatOf fayl nomi kengaytmasidan (yuklash so‘rovi kengaytmani regex bilan cheklaydi).
func FormatOf(fileName string) string {
	if m := extension.FindStringSubmatch(strings.ToLower(fileName)); m != nil {
		return m[1]
	}
	return "msi"
}

// KindOf contracts `softwarePackageSchema.kind`.
func KindOf(format string) string {
	if format == "nsu" {
		return "netschool"
	}
	return format
}

// PackageFile shortcut: msi va nsu avvalgidek `.msi` bilan saqlanadi (Nest bilan umumiy ombor); Unix paketlari o‘z kengaytmasi bilan.
func PackageFile(dir, sha256, format string) string {
	if format != "deb" && format != "rpm" && format != "pkg" {
		format = "msi"
	}
	return filepath.Join(dir, sha256+"."+format)
}

// Package contracts `softwarePackageSchema`.
type Package struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	Name      string     `json:"name"`
	Version   string     `json:"version"`
	FileName  string     `json:"fileName"`
	Size      int64      `json:"size"`
	SHA256    string     `json:"sha256"`
	CreatedAt httpx.Time `json:"createdAt"`
}

// List GET /software/packages: katalogni o‘rnatish huquqi bor har kim (istalgan binoda) ko‘radi.
func (s *Service) List(ctx context.Context, a *access.Actor, corr string) ([]Package, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	allowed := access.Authorize(*a, "software.deploy", access.Target{OrganizationID: a.OrganizationID})
	for _, as := range a.Assignments {
		if as.SiteID != nil {
			allowed = allowed || access.Authorize(*a, "software.deploy", access.Target{OrganizationID: a.OrganizationID, SiteID: as.SiteID})
		}
	}
	if !allowed {
		return nil, access.Deny(ctx, s.DB, a, corr, "software.deploy", audit.Target{TargetType: "software_catalog", TargetID: "*"}, nil)
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, format, name, version, file_name, size, sha256, created_at FROM software_packages
		WHERE organization_id = $1 AND retired_at IS NULL ORDER BY created_at DESC`, a.OrganizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Package{}
	for rows.Next() {
		var p Package
		var format string
		var created time.Time
		if err := rows.Scan(&p.ID, &format, &p.Name, &p.Version, &p.FileName, &p.Size, &p.SHA256, &created); err != nil {
			return nil, err
		}
		p.Kind, p.CreatedAt = KindOf(format), httpx.Time(created)
		out = append(out, p)
	}
	return out, rows.Err()
}

// Meta `uploadPackageQuerySchema` natijasi (name va version qirqilgan).
type Meta struct{ Name, Version, FileName string }

var fileName = regexp.MustCompile(`(?i)^[^/\\\p{Cc}]+\.(msi|nsu|deb|rpm|pkg)$`)

// parseMeta so‘rov satridan; takroriy kalit (massiv) rad etiladi, ortiqcha kalitlar e’tiborsiz.
func parseMeta(q map[string][]string) (Meta, bool) {
	text := func(key string, trim bool, max int) (string, bool) {
		v := q[key]
		if len(v) != 1 {
			return "", false
		}
		s := v[0]
		if trim {
			s = httpx.JSTrim(s)
		}
		n := utf8.RuneCountInString(s)
		return s, n >= 1 && n <= max
	}
	var m Meta
	var ok1, ok2, ok3 bool
	m.Name, ok1 = text("name", true, 100)
	m.Version, ok2 = text("version", true, 50)
	m.FileName, ok3 = text("fileName", false, 200)
	return m, ok1 && ok2 && ok3 && fileName.MatchString(m.FileName)
}

func (s *Service) publisher(ctx context.Context, a *access.Actor, corr, target string) error {
	if a == nil {
		return access.ErrUnauthenticated
	}
	return access.Require(ctx, s.DB, a, corr, "software.publish", access.Target{OrganizationID: a.OrganizationID},
		audit.Target{TargetType: "software_package", TargetID: target})
}

func (s *Service) audited(ctx context.Context, tx *sql.Tx, a *access.Actor, corr, action, id string, details map[string]any) error {
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &a.OrganizationID, ActorUserID: &a.UserID, Action: action,
		TargetType: "software_package", TargetID: id, Result: "succeeded", Details: details}, corr)
}

// Upload POST /software/packages: tana — paketning o‘zi. Ruxsat va ombor tanadan oldin tekshiriladi.
func (s *Service) Upload(ctx context.Context, a *access.Actor, corr string, meta Meta, body io.Reader) (*Package, error) {
	if err := s.publisher(ctx, a, corr, meta.FileName); err != nil {
		return nil, err
	}
	if s.Config == nil {
		return nil, &httpx.APIError{Code: "capability_unavailable", Message: "Package storage is not configured"}
	}
	if err := os.MkdirAll(s.Config.Dir, 0o755); err != nil {
		return nil, err
	}
	temp := filepath.Join(s.Config.Dir, ".upload-"+uuid.New())
	defer os.Remove(temp)
	got, err := receive.File(body, temp, s.Config.MaxBytes, magicMax)
	if err != nil {
		return nil, err
	}
	// Tana sekin kelgan bo‘lishi mumkin: DB bosqichi uchun yangi kontekst.
	ctx, cancel := httpx.After(ctx)
	defer cancel()
	invalid := func(message string) error { return &httpx.APIError{Code: "validation_failed", Message: message} }
	if got.TooLarge {
		return nil, invalid("File is too large")
	}
	format, target, targetArch := FormatOf(meta.FileName), "windows", (*string)(nil)
	name, version := meta.Name, meta.Version
	if format == "nsu" {
		var manifest Manifest
		ok := false
		if s.Config.UpdateKey != "" {
			if manifest, ok, err = ReadBundle(temp, s.Config.UpdateKey); err != nil {
				return nil, err
			}
		}
		if !ok {
			return nil, invalid("File is not an update signed with the release key")
		}
		// Nom va versiya imzolangan manifestdan: admin qo‘lda yozgani bilan adashtirilmaydi.
		name, version, target, targetArch = "NetSchool", manifest.Version, manifest.OS, &manifest.Arch
	} else {
		expected := magic[format]
		if !bytes.HasPrefix(got.Head, expected.head) {
			return nil, invalid("File is not a " + expected.label + " package")
		}
		target = expected.os
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, packagesLock); err != nil {
		return nil, err
	}
	out := &Package{Kind: KindOf(format), Name: name, Version: version, FileName: meta.FileName, Size: got.Size, SHA256: got.SHA256}
	var created time.Time
	// Takror (parallel yuklash ham) qisman unique indeks bilan rad etiladi.
	err = tx.QueryRowContext(ctx, `INSERT INTO software_packages (organization_id, name, version, file_name, size, sha256, os, arch, format,
		created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, created_at`,
		a.OrganizationID, name, version, meta.FileName, got.Size, got.SHA256, target, targetArch, format, a.UserID, s.now()).Scan(&out.ID, &created)
	if pgerr.IsUnique(err) {
		return nil, &httpx.APIError{Code: "conflict", Message: "This file is already in the catalog", Reason: "package_exists"}
	}
	if err != nil {
		return nil, err
	}
	out.CreatedAt = httpx.Time(created)
	if err := s.audited(ctx, tx, a, corr, "software.package_upload", out.ID, a.Stamp(map[string]any{"name": name, "version": version,
		"fileName": meta.FileName, "format": format, "os": target, "arch": targetArch, "size": got.Size, "sha256": got.SHA256})); err != nil {
		return nil, err
	}
	// Fayl yozuvdan keyin joyiga qo‘yiladi: rename yiqilsa yozuv ham bekor bo‘ladi.
	if err := os.Rename(temp, PackageFile(s.Config.Dir, got.SHA256, format)); err != nil {
		return nil, err
	}
	return out, tx.Commit()
}

// Retire DELETE /software/packages/:id. Fayl bu yerda o‘chirilmaydi: boshlangan amallar uni hali yuklayotgan bo‘lishi mumkin
// (NetSchool relizini Purge o‘chiradi).
func (s *Service) Retire(ctx context.Context, a *access.Actor, corr, id string) error {
	if err := s.publisher(ctx, a, corr, id); err != nil {
		return err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var found, name, version string
	err = sql.ErrNoRows
	if httpx.IsUUID(id) {
		err = tx.QueryRowContext(ctx, `UPDATE software_packages SET retired_at = $3 WHERE id = $1 AND organization_id = $2 AND retired_at IS NULL
			RETURNING id, name, version`, id, a.OrganizationID, s.now()).Scan(&found, &name, &version)
	}
	if err == sql.ErrNoRows {
		return &httpx.APIError{Code: "not_found"}
	}
	if err != nil {
		return err
	}
	if err := s.audited(ctx, tx, a, corr, "software.package_retire", found, map[string]any{"name": name, "version": version}); err != nil {
		return err
	}
	return tx.Commit()
}

// publishers sozlamadagi ro‘yxat (nil emas).
func (s *Service) publishers() []string {
	if s.Config == nil {
		return []string{}
	}
	return append([]string{}, s.Config.Publishers...)
}
