package policy

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

const maxListedVersions = 100

// BaselineResponse contracts `baselinePolicyResponseSchema`.
type BaselineResponse struct {
	Current   *Version   `json:"current"`
	Effective *Effective `json:"effective"`
}

// baselineScope policy.service.ts `baselineScope`: bazaviy ko‘lam + ruxsat (rasm yuklash va o‘qish ham shu qoidadan o‘tadi).
func (s *Service) baselineScope(ctx context.Context, a *access.Actor, corr string, siteID *string, action string) (scope, error) {
	if a == nil {
		return scope{}, access.ErrUnauthenticated
	}
	target := "organization"
	if siteID != nil {
		target = *siteID
	}
	on := audit.Target{TargetType: "policy_scope", TargetID: target}
	if siteID != nil {
		var id string
		err := s.DB.QueryRowContext(ctx, `SELECT id FROM sites WHERE id = $1 AND organization_id = $2`, *siteID, a.OrganizationID).Scan(&id)
		if err == sql.ErrNoRows {
			return scope{}, access.Deny(ctx, s.DB, a, corr, action, on, nil)
		}
		if err != nil {
			return scope{}, err
		}
	}
	if err := access.Require(ctx, s.DB, a, corr, action, access.Target{OrganizationID: a.OrganizationID, SiteID: siteID}, on); err != nil {
		return scope{}, err
	}
	return scope{organizationID: a.OrganizationID, siteID: siteID, layer: "baseline"}, nil
}

// currentDocument ko‘lamning joriy hujjati (bazadagi tartibda) yoki nil.
func currentDocument(ctx context.Context, q queryRower, sc scope) (*jsonord.Obj, int, error) {
	v, err := current(ctx, q, sc)
	if err != nil || v == nil {
		return nil, 0, err
	}
	doc, _ := v.Document.(*jsonord.Obj)
	return doc, v.Version, nil
}

// EffectiveBaseline policy.service.ts `effectiveBaseline`: tashkilot ⊕ site bazaviy qatlami; revision har ko‘lamning versiya raqami (0 — yo‘q).
type EffectiveBaseline struct {
	Revision Revision   `json:"revision"`
	Document *Effective `json:"document"`
	Hash     string     `json:"hash"`
}

func effectiveBaseline(ctx context.Context, q queryRower, organizationID, siteID string) (*EffectiveBaseline, error) {
	base := scope{organizationID: organizationID, layer: "baseline"}
	org, orgVersion, err := currentDocument(ctx, q, base)
	if err != nil {
		return nil, err
	}
	base.siteID = &siteID
	site, siteVersion, err := currentDocument(ctx, q, base)
	if err != nil {
		return nil, err
	}
	doc := Merge(org, site)
	return &EffectiveBaseline{Revision: Revision{Org: orgVersion, Site: siteVersion}, Document: doc, Hash: doc.Hash()}, nil
}

// GetBaseline GET /policies/baseline.
func (s *Service) GetBaseline(ctx context.Context, a *access.Actor, corr string, siteID *string) (*BaselineResponse, error) {
	sc, err := s.baselineScope(ctx, a, corr, siteID, "policy.read")
	if err != nil {
		return nil, err
	}
	v, err := current(ctx, s.DB, sc)
	if err != nil {
		return nil, err
	}
	out := &BaselineResponse{Current: v}
	if siteID == nil {
		var doc *jsonord.Obj
		if v != nil {
			doc, _ = v.Document.(*jsonord.Obj)
		}
		out.Effective = Merge(doc, nil)
		return out, nil
	}
	effective, err := effectiveBaseline(ctx, s.DB, sc.organizationID, *siteID)
	if err != nil {
		return nil, err
	}
	out.Effective = effective.Document
	return out, nil
}

// ListBaseline GET /policies/baseline/versions: oxirgi 100 versiya, yangisidan eskisiga.
func (s *Service) ListBaseline(ctx context.Context, a *access.Actor, corr string, siteID *string) ([]*Version, error) {
	sc, err := s.baselineScope(ctx, a, corr, siteID, "policy.read")
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT `+versionColumns+` FROM policy_versions v WHERE `+scopeWhere+` ORDER BY v.version DESC LIMIT $5`, append(sc.args(), maxListedVersions)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Version{}
	for rows.Next() {
		v, err := scanVersion(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// Impact GET /policies/baseline/impact: dastur taqiqini yoqishda tasdiqlanadigan qurilmalar soni.
func (s *Service) Impact(ctx context.Context, a *access.Actor, corr string, siteID *string) (int, error) {
	sc, err := s.baselineScope(ctx, a, corr, siteID, "policy.manage")
	if err != nil {
		return 0, err
	}
	return s.deviceCount(ctx, sc)
}

// deviceCount ko‘lamdagi ro‘yxatdan chiqarilmagan qurilmalar.
func (s *Service) deviceCount(ctx context.Context, sc scope) (int, error) {
	var n int
	err := s.DB.QueryRowContext(ctx, `SELECT count(*) FROM devices WHERE organization_id = $1 AND retired_at IS NULL AND ($2::uuid IS NULL OR site_id = $2)`,
		sc.organizationID, sc.siteID).Scan(&n)
	return n, err
}

// requireConfirmation power.service.ts: ko‘p qurilmali amal uchun admin ko‘rgan son joriy songa aynan teng bo‘lishi shart.
func requireConfirmation(count int, confirmed *int) error {
	if count > 1 && (confirmed == nil || *confirmed != count) {
		return &httpx.APIError{Code: "confirmation_required"}
	}
	return nil
}

// confirmAppBlocking faqat joriy versiyada o‘chiq, yangisida yoqiq bo‘lganda (R24): ommaviy xavfli amal — son tasdiqlanadi.
func (s *Service) confirmAppBlocking(ctx context.Context, sc scope, document *jsonord.Obj, confirmed *int) error {
	if !BlocksAppInstall(document) {
		return nil
	}
	cur, _, err := currentDocument(ctx, s.DB, sc)
	if err != nil || BlocksAppInstall(cur) {
		return err
	}
	n, err := s.deviceCount(ctx, sc)
	if err != nil {
		return err
	}
	return requireConfirmation(n, confirmed)
}

// storedWallpaper assertWallpaperStored: bu hub’da yo‘q rasmga ishora qiluvchi siyosat qurilmalarga 404 beradi, shuning uchun saqlanmaydi.
func (s *Service) storedWallpaper(document *jsonord.Obj) error {
	image, _ := path(document, "os", "wallpaperImage").(*jsonord.Obj)
	if image == nil {
		return nil
	}
	sha, _ := image.Get("sha256").(string)
	kind, _ := image.Get("contentType").(string)
	size, _ := image.Get("size").(float64)
	notUploaded := &httpx.APIError{Code: "validation_failed", Message: "Wallpaper image is not uploaded"}
	if s.FilesDir == "" {
		return notUploaded
	}
	if info, err := os.Stat(wallpaperPath(s.FilesDir, sha, kind)); err != nil || float64(info.Size()) != size {
		return notUploaded
	}
	return nil
}

var wallpaperExt = map[string]string{"image/jpeg": "jpg", "image/png": "png"}

func wallpaperPath(dir, sha, contentType string) string {
	return filepath.Join(dir, "wallpapers", sha+"."+wallpaperExt[contentType])
}

// PutBaseline PUT /policies/baseline.
func (s *Service) PutBaseline(ctx context.Context, a *access.Actor, corr string, siteID *string, ifMatch int, doc *jsonord.Obj, confirmed *int) (int, *Version, error) {
	sc, err := s.baselineScope(ctx, a, corr, siteID, "policy.manage")
	if err != nil {
		return 0, nil, err
	}
	if err := s.storedWallpaper(doc); err != nil {
		return 0, nil, err
	}
	if err := s.confirmAppBlocking(ctx, sc, doc, confirmed); err != nil {
		return 0, nil, err
	}
	text, err := jsonord.Marshal(doc)
	if err != nil {
		return 0, nil, err
	}
	return s.createVersion(ctx, a, corr, sc, ifMatch, string(text), hashOf(doc), nil)
}

// Restore POST /policies/baseline/versions/:id/restore: eski versiya mazmuni yangi versiya sifatida (restored_from bilan) yoziladi.
func (s *Service) Restore(ctx context.Context, a *access.Actor, corr, versionID string, ifMatch int, confirmed *int) (int, *Version, error) {
	if a == nil {
		return 0, nil, access.ErrUnauthenticated
	}
	on := audit.Target{TargetType: "policy_version", TargetID: versionID}
	var old *Version
	if httpx.IsUUID(versionID) {
		v, err := scanVersion(s.DB.QueryRowContext(ctx, `SELECT `+versionColumns+` FROM policy_versions v WHERE v.id = $1 AND v.organization_id = $2`, versionID, a.OrganizationID))
		if err != nil && err != sql.ErrNoRows {
			return 0, nil, err
		}
		old = v
	}
	if old == nil || old.Layer != "baseline" {
		return 0, nil, access.Deny(ctx, s.DB, a, corr, "policy.manage", on, nil)
	}
	sc, err := s.baselineScope(ctx, a, corr, old.SiteID, "policy.manage")
	if err != nil {
		return 0, nil, err
	}
	doc, _ := old.Document.(*jsonord.Obj)
	if err := s.storedWallpaper(doc); err != nil {
		return 0, nil, err
	}
	if err := s.confirmAppBlocking(ctx, sc, doc, confirmed); err != nil {
		return 0, nil, err
	}
	text, err := jsonord.Marshal(old.Document)
	if err != nil {
		return 0, nil, err
	}
	return s.createVersion(ctx, a, corr, sc, ifMatch, string(text), hashOf(old.Document), &old.ID)
}
