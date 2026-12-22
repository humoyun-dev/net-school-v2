package software

import (
	"context"
	"database/sql"
	"regexp"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// HelperAction helper’ga beriladigan amal (kalit tartibi Nest `{...action, publishers}`).
type HelperAction struct {
	ID         string   `json:"id"`
	Type       string   `json:"type"`
	Format     string   `json:"format"`
	SHA256     string   `json:"sha256"`
	Size       int64    `json:"size"`
	Publishers []string `json:"publishers"`
}

// Fetch GET /device/helper/software-action: qurilmaning eng eski kutilayotgan amali; olib ketilgan payt yoziladi.
func (s *Service) Fetch(ctx context.Context, device deviceauth.Device) (*HelperAction, error) {
	var out HelperAction
	// Yangilanish Companion’ni qayta ishga tushiradi (bloklangan ekran ochiladi): dars tugaguncha berilmaydi.
	err := s.DB.QueryRowContext(ctx, `SELECT a.id, a.type, p.format, p.sha256, p.size FROM software_action_targets t
		JOIN software_actions a ON a.id = t.action_id JOIN software_packages p ON p.id = a.package_id
		WHERE t.device_id = $1 AND t.status = 'pending' AND NOT (a.type = 'update' AND EXISTS (
			SELECT 1 FROM lesson_devices ld WHERE ld.device_id = t.device_id AND ld.released_at IS NULL))
		ORDER BY a.created_at, a.id LIMIT 1`, device.ID).Scan(&out.ID, &out.Type, &out.Format, &out.SHA256, &out.Size)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if _, err := s.DB.ExecContext(ctx, `UPDATE software_action_targets SET fetched_at = $3 WHERE action_id = $1 AND device_id = $2 AND fetched_at IS NULL`,
		out.ID, device.ID, s.now()); err != nil {
		return nil, err
	}
	// Ro‘yxat har gal sozlamadan; noshir ro‘yxati faqat Windows (Authenticode) uchun.
	out.Publishers = []string{}
	if out.Format == "msi" || out.Format == "nsu" {
		out.Publishers = s.publishers()
	}
	return &out, nil
}

// Download faqat shu qurilmada kutilayotgan amalning paketi: fayl yo‘li faqat bazadagi qator topilgach quriladi.
func (s *Service) Download(ctx context.Context, device deviceauth.Device, sha256 string) (path string, size int64, err error) {
	var format string
	err = s.DB.QueryRowContext(ctx, `SELECT p.size, p.format, p.sha256 FROM software_action_targets t
		JOIN software_actions a ON a.id = t.action_id JOIN software_packages p ON p.id = a.package_id
		WHERE t.device_id = $1 AND t.status = 'pending' AND p.sha256 = $2 LIMIT 1`, device.ID, sha256).Scan(&size, &format, &sha256)
	if err == sql.ErrNoRows || err == nil && s.Config == nil {
		return "", 0, &httpx.APIError{Code: "scope_denied"}
	}
	if err != nil {
		return "", 0, err
	}
	return PackageFile(s.Config.Dir, sha256, format), size, nil
}

// HelperResult `helperSoftwareResultSchema`.
type HelperResult struct {
	Outcome        string
	Code           *string
	RebootRequired *bool
}

var resultCode = regexp.MustCompile(`^[a-z0-9_]{1,40}$`)

func parseResult(b httpx.Body) (HelperResult, bool) {
	var r HelperResult
	if !b.Within("outcome", "code", "rebootRequired") {
		return r, false
	}
	var ok bool
	if r.Outcome, ok = b.Str("outcome"); !ok || r.Outcome != "done" && r.Outcome != "failed" {
		return r, false
	}
	if _, present := b["code"]; present {
		code, ok := b.Str("code")
		if !ok || !resultCode.MatchString(code) {
			return r, false
		}
		r.Code = &code
	}
	if _, present := b["rebootRequired"]; present {
		v, ok := b.Bool("rebootRequired")
		if !ok {
			return r, false
		}
		r.RebootRequired = &v
	}
	return r, true
}

// Report kech kelgan natija (bekor qilingan, muddati o‘tgan) ham yoziladi: amal bajarib bo‘lingan. Yakunlangani o‘zgarmaydi.
// Natija faqat o‘z qatorini qulflaydi: yuzlab kompyuter bir vaqtda javob bersa ham amal qatorida navbat bo‘lmaydi.
func (s *Service) Report(ctx context.Context, device deviceauth.Device, actionID, corr string, result HelperResult) error {
	denied := &httpx.APIError{Code: "scope_denied"}
	if !httpx.IsUUID(actionID) {
		return denied
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var status, organizationID, siteID string
	var batch sql.NullInt64
	err = tx.QueryRowContext(ctx, `SELECT status, organization_id, site_id, batch FROM software_action_targets
		WHERE action_id = $1 AND device_id = $2 FOR UPDATE`, actionID, device.ID).Scan(&status, &organizationID, &siteID, &batch)
	if err == sql.ErrNoRows || err == nil && status == "queued" {
		return denied
	}
	if err != nil {
		return err
	}
	if status == "done" || status == "failed" {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `UPDATE software_action_targets SET status = $3, code = $4, reboot_required = $5, finished_at = $6, updated_at = $6
		WHERE action_id = $1 AND device_id = $2`, actionID, device.ID, result.Outcome, result.Code,
		result.RebootRequired != nil && *result.RebootRequired, s.now()); err != nil {
		return err
	}
	if status == "cancelled" || status == "expired" {
		// Kampus yopilgan rollout sonlarini ham qayta yuboradi. Eski hisob shu versiyani tasdiqlay olmaydi.
		if _, err := tx.ExecContext(ctx, `UPDATE campus_action_receipts SET needs_refresh = true, result_version = result_version + 1
			WHERE local_ref = $1`, actionID); err != nil {
			return err
		}
	}
	details := map[string]any{"actionId": actionID, "outcome": result.Outcome}
	if result.Code != nil {
		details["code"] = *result.Code
	}
	if result.RebootRequired != nil {
		details["rebootRequired"] = *result.RebootRequired
	}
	outcome := "failed"
	if result.Outcome == "done" {
		outcome = "succeeded"
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &organizationID, SiteID: &siteID, Action: "software.result", TargetType: "device",
		TargetID: device.ID, Result: outcome, Details: details}, corr); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if !batch.Valid {
		return nil
	}
	return s.advanceIfSettled(ctx, actionID, batch.Int64)
}

// advanceIfSettled amal faqat natija kelgan partiyada kutilayotgan kompyuter qolmaganda qulflanadi (oldingi partiyadagi
// oflayn kompyuter bunga xalaqit bermaydi). Vaqtga bog‘liq o‘tishlar — maintenance ishchisida.
func (s *Service) advanceIfSettled(ctx context.Context, actionID string, batch int64) error {
	var waiting bool
	if err := s.DB.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM software_action_targets WHERE action_id = $1 AND batch = $2 AND status = 'pending')`,
		actionID, batch).Scan(&waiting); err != nil || waiting {
		return err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	current, err := lock(ctx, tx, actionID)
	if err != nil {
		return err
	}
	if err := advance(ctx, tx, current, s.now()); err != nil {
		return err
	}
	return tx.Commit()
}
