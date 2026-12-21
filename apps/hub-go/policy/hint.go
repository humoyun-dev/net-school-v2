package policy

import (
	"context"
	"database/sql"
)

// Revision contracts `baselineRevisionSchema`: har ko‘lamning joriy versiya raqami (0 — yo‘q).
type Revision struct {
	Org  int `json:"org"`
	Site int `json:"site"`
}

// LessonRevision contracts `lessonRevisionSchema`.
type LessonRevision struct {
	LessonID string `json:"lessonId"`
	Version  int    `json:"version"`
}

// Hint contracts `policyHintSchema` (policy-delivery.service.ts `hintOf`): qurilma versiya o‘zgarsa siyosatni qayta oladi.
type Hint struct {
	Baseline Revision        `json:"baseline"`
	Lesson   *LessonRevision `json:"lesson"`
}

// HintOf `hintOf(device, lessonId)`: bazaviy qatlamning tashkilot/sayt versiyasi va faol dars qatlami (bo‘lsa).
// shortcut: siyosat yetkazish yo‘llari (GET /device/policy va boshqalar) Task 12 da; bu yerda faqat heartbeat va lock-state ishorasi.
func HintOf(ctx context.Context, db *sql.DB, organizationID, siteID string, lessonID *string) (Hint, error) {
	var h Hint
	if err := db.QueryRowContext(ctx, `SELECT
			COALESCE((SELECT version FROM policy_assignments WHERE organization_id = $1 AND layer = 'baseline' AND lesson_id IS NULL AND site_id IS NULL LIMIT 1), 0),
			COALESCE((SELECT version FROM policy_assignments WHERE organization_id = $1 AND layer = 'baseline' AND lesson_id IS NULL AND site_id = $2 LIMIT 1), 0)`,
		organizationID, siteID).Scan(&h.Baseline.Org, &h.Baseline.Site); err != nil {
		return h, err
	}
	if lessonID == nil {
		return h, nil
	}
	var version int
	err := db.QueryRowContext(ctx, `SELECT v.version FROM policy_assignments a JOIN policy_versions v ON v.id = a.version_id
		WHERE a.organization_id = $1 AND a.site_id = $2 AND a.layer = 'lesson' AND a.lesson_id = $3 LIMIT 1`, organizationID, siteID, *lessonID).Scan(&version)
	if err == sql.ErrNoRows {
		return h, nil
	}
	if err != nil {
		return h, err
	}
	h.Lesson = &LessonRevision{LessonID: *lessonID, Version: version}
	return h, nil
}
