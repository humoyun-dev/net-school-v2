package policy

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/archive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/receive"
)

// Sarlavha bo‘yicha tur: JPEG `FF D8 FF`, PNG 8 baytli imzo. Boshqa narsa (SVG, GIF…) rasm hisoblanmaydi.
var (
	pngHead = []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	jpgHead = []byte{0xff, 0xd8, 0xff}
)

func imageKind(head []byte) string {
	switch {
	case bytes.HasPrefix(head, pngHead):
		return "image/png"
	case bytes.HasPrefix(head, jpgHead):
		return "image/jpeg"
	}
	return ""
}

// WallpaperImage contracts `wallpaperImageSchema` (POST /policies/wallpaper-image javobi).
type WallpaperImage struct {
	SHA256      string `json:"sha256"`
	ContentType string `json:"contentType"`
	Size        int64  `json:"size"`
}

// WallpaperFile ochilgan rasm fayli: sarlavhalar uchun tur va hajm.
type WallpaperFile struct {
	Path, ContentType string
	Size              int64
}

func (s *Service) wallpaperDir() (string, error) {
	if s.FilesDir == "" {
		return "", &httpx.APIError{Code: "capability_unavailable", Message: "File storage is not configured"}
	}
	return filepath.Join(s.FilesDir, "wallpapers"), nil
}

// UploadWallpaper POST /policies/wallpaper-image: hamma kompyuterga bitta oboi rasmi (spec §3). Baytlar `FILES_DIR/wallpapers/<sha256>.<jpg|png>`
// da (kontent bo‘yicha manzil), siyosatda faqat izi; DB, outbox va auditga tushmaydi. Bir xil baytlar bir xil nomga tushadi: takror yuklash zararsiz.
func (s *Service) UploadWallpaper(ctx context.Context, a *access.Actor, corr string, siteID *string, body io.Reader) (*WallpaperImage, error) {
	sc, err := s.baselineScope(ctx, a, corr, siteID, "policy.manage")
	if err != nil {
		return nil, err
	}
	dir, err := s.wallpaperDir()
	if err != nil {
		return nil, err
	}
	if err := archive.Writable(ctx, s.DB, "lesson files", s.FilesDir, archive.FilesRows); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	temp := filepath.Join(dir, ".upload-"+uuid())
	defer os.Remove(temp)
	got, err := receive.File(body, temp, wallpaperMaxBytes, len(pngHead))
	if err != nil {
		return nil, err
	}
	kind := imageKind(got.Head)
	if got.TooLarge || got.Size == 0 || kind == "" {
		return nil, &httpx.APIError{Code: "validation_failed", Message: "File is not a JPEG or PNG image up to 10 MB"}
	}
	if err := os.Rename(temp, wallpaperPath(s.FilesDir, got.SHA256, kind)); err != nil {
		return nil, err
	}
	image := &WallpaperImage{SHA256: got.SHA256, ContentType: kind, Size: got.Size}
	target := "organization"
	if siteID != nil {
		target = *siteID
	}
	org := sc.organizationID
	err = audit.Write(ctx, s.DB, audit.Entry{OrganizationID: &org, SiteID: sc.siteID, ActorUserID: &a.UserID, Action: "policy.wallpaper_upload",
		TargetType: "policy_scope", TargetID: target, Result: "succeeded",
		Details: map[string]any{"sha256": image.SHA256, "contentType": image.ContentType, "size": image.Size}}, corr)
	return image, err
}

// uuid tasodifiy UUIDv4 (vaqtinchalik fayl nomi).
func uuid() string {
	var b [16]byte
	rand.Read(b[:])
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// WallpaperForPanel GET /policies/wallpaper-image/:sha256: chaqiruvchining ko‘lamidagi (tashkilot qatlami yoki so‘ralgan sayt qatlami)
// bazaviy versiya ishora qilgan rasm; yuklangan-saqlanmagan rasm va boshqa saytning rasmi ko‘rinmaydi.
func (s *Service) WallpaperForPanel(ctx context.Context, a *access.Actor, corr string, siteID *string, sha string) (*WallpaperFile, error) {
	sc, err := s.baselineScope(ctx, a, corr, siteID, "policy.read")
	if err != nil {
		return nil, err
	}
	if !sha256Pattern.MatchString(sha) {
		return nil, &httpx.APIError{Code: "not_found"}
	}
	var text string
	err = s.DB.QueryRowContext(ctx, `SELECT (document #> '{os,wallpaperImage}')::text FROM policy_versions
		WHERE organization_id = $1 AND layer = 'baseline' AND (site_id IS NULL OR site_id = $2::uuid)
		  AND document #>> '{os,wallpaperImage,sha256}' = $3 LIMIT 1`, sc.organizationID, sc.siteID, sha).Scan(&text)
	if err == sql.ErrNoRows {
		return nil, &httpx.APIError{Code: "not_found"}
	}
	if err != nil {
		return nil, err
	}
	image, _ := parseObj(text)
	return s.openWallpaper(image)
}

// WallpaperForDevice GET /device/wallpaper/:sha256: faqat o‘zining samarali bazaviy siyosatidagi rasm.
func (s *Service) WallpaperForDevice(ctx context.Context, device deviceauth.Device, sha string) (*WallpaperFile, error) {
	effective, err := effectiveBaseline(ctx, s.DB, device.OrganizationID, device.SiteID)
	if err != nil {
		return nil, err
	}
	image := effective.Document.OS.WallpaperImage
	if image == nil || image.Get("sha256") != sha {
		image = nil
	}
	return s.openWallpaper(image)
}

func (s *Service) openWallpaper(image *jsonord.Obj) (*WallpaperFile, error) {
	notFound := &httpx.APIError{Code: "not_found"}
	if image == nil {
		return nil, notFound
	}
	sha, _ := image.Get("sha256").(string)
	kind, _ := image.Get("contentType").(string)
	if !sha256Pattern.MatchString(sha) {
		return nil, notFound
	}
	if s.FilesDir == "" {
		return nil, &httpx.APIError{Code: "capability_unavailable", Message: "File storage is not configured"}
	}
	path := wallpaperPath(s.FilesDir, sha, kind)
	info, err := os.Stat(path)
	if err != nil {
		return nil, notFound
	}
	return &WallpaperFile{Path: path, ContentType: kind, Size: info.Size()}, nil
}
