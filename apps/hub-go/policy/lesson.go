package policy

import (
	"context"
	"database/sql"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
)

// Version contracts `PolicyVersion`; maydon tartibi Nest `toPolicyVersion` dagidek (ETag shunga bog‘liq).
type Version struct {
	ID           string     `json:"id"`
	Layer        string     `json:"layer"`
	SiteID       *string    `json:"siteId"`
	LessonID     *string    `json:"lessonId"`
	Version      int        `json:"version"`
	Document     any        `json:"document"`
	ContentHash  string     `json:"contentHash"`
	CreatedBy    string     `json:"createdBy"`
	CreatedAt    httpx.Time `json:"createdAt"`
	RestoredFrom *string    `json:"restoredFrom"`
}

// Service policy.service.ts: bazaviy qatlam (IT admin) va dars qatlami (o‘qituvchi); versiyalar immutable, yozish `If-Match` bilan.
// Now nil bo‘lsa soat vaqti. FilesDir bo‘sh bo‘lsa oboi rasmi saqlanmaydi (`capability_unavailable`).
// shortcut: markaz aktori (centralActor) audit’i Task 14 (kampus) da.
type Service struct {
	DB       *sql.DB
	Now      func() time.Time
	FilesDir string
	// Extensions do‘kondagi NetSchool extension ID’lari (Helper forcelist’i uchun); null — hali chiqarilmagan.
	Extensions Extensions
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

const versionColumns = `v.id, v.layer, v.site_id, v.lesson_id, v.version, v.document::text, v.content_hash, v.created_by, v.created_at, v.restored_from`

type scanner interface{ Scan(...any) error }

func scanVersion(row scanner) (*Version, error) {
	var v Version
	var document string
	var at time.Time
	if err := row.Scan(&v.ID, &v.Layer, &v.SiteID, &v.LessonID, &v.Version, &document, &v.ContentHash, &v.CreatedBy, &at, &v.RestoredFrom); err != nil {
		return nil, err
	}
	parsed, err := jsonord.Parse([]byte(document))
	if err != nil {
		return nil, err
	}
	v.Document, v.CreatedAt = parsed, httpx.Time(at)
	return &v, nil
}

// scope policy.service.ts `PolicyScope`: tashkilot, bino (nil — tashkilot qatlami), qatlam va dars (faqat dars qatlamida).
type scope struct {
	organizationID   string
	siteID, lessonID *string
	layer            string
}

// where assignment/version qatorlari uchun ko‘lam sharti: `$1..$4` = tashkilot, bino, qatlam, dars (nil `IS NOT DISTINCT`).
func (sc scope) args() []any { return []any{sc.organizationID, sc.siteID, sc.layer, sc.lessonID} }

const scopeWhere = `organization_id = $1 AND site_id IS NOT DISTINCT FROM $2::uuid AND layer = $3 AND lesson_id IS NOT DISTINCT FROM $4::uuid`

type queryRower interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// current ko‘lamning joriy versiyasi (assignment orqali) yoki nil.
func current(ctx context.Context, q queryRower, sc scope) (*Version, error) {
	v, err := scanVersion(q.QueryRowContext(ctx, `SELECT `+versionColumns+` FROM policy_assignments a JOIN policy_versions v ON v.id = a.version_id
		WHERE a.organization_id = $1 AND a.site_id IS NOT DISTINCT FROM $2::uuid AND a.layer = $3 AND a.lesson_id IS NOT DISTINCT FROM $4::uuid LIMIT 1`, sc.args()...))
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return v, err
}

type lessonScope struct {
	scope
	active bool
}

// scope Nest `#lessonScope`: topilmagan, yaroqsiz va begona dars bir xil rad etiladi.
func (s *Service) lessonScope(ctx context.Context, a *access.Actor, corr, lessonID, action string) (*lessonScope, error) {
	on := audit.Target{TargetType: "lesson", TargetID: lessonID}
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	if httpx.IsUUID(lessonID) {
		var org, site, id, room, teacher, status string
		err := s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, teacher_user_id, status FROM lessons WHERE id = $1 AND organization_id = $2`,
			lessonID, a.OrganizationID).Scan(&id, &org, &site, &room, &teacher, &status)
		switch {
		case err == nil:
			target := access.Target{OrganizationID: org, SiteID: &site, RoomID: room, OwnerUserID: teacher}
			if err := access.Require(ctx, s.DB, a, corr, action, target, on); err != nil {
				return nil, err
			}
			return &lessonScope{scope{org, &site, &id, "lesson"}, status == "active"}, nil
		case err != sql.ErrNoRows:
			return nil, err
		}
	}
	return nil, access.Deny(ctx, s.DB, a, corr, action, on, nil)
}

// GetLesson GET /lessons/:lessonId/policy: joriy versiya yoki nil.
func (s *Service) GetLesson(ctx context.Context, a *access.Actor, corr, lessonID string) (*Version, error) {
	sc, err := s.lessonScope(ctx, a, corr, lessonID, "lesson.read")
	if err != nil {
		return nil, err
	}
	return current(ctx, s.DB, sc.scope)
}

// PutLesson PUT /lessons/:lessonId/policy (If-Match: joriy versiya | 0). Qaytadi: 201 yangi yoki 200 joriy (mazmun bir xil).
func (s *Service) PutLesson(ctx context.Context, a *access.Actor, corr, lessonID string, ifMatch int, doc LessonDocument) (int, *Version, error) {
	sc, err := s.lessonScope(ctx, a, corr, lessonID, "lesson.policy")
	if err != nil {
		return 0, nil, err
	}
	// Tugagan darsning qatlami qurilmaga berilmaydi.
	if !sc.active {
		return 0, nil, &httpx.APIError{Code: "conflict"}
	}
	body, err := jsonord.Marshal(doc)
	if err != nil {
		return 0, nil, err
	}
	return s.createVersion(ctx, a, corr, sc.scope, ifMatch, string(body), doc.Hash(), nil)
}

// createVersion policy.service.ts `createVersion`: yangi immutable versiya + assignment + audit bitta tranzaksiyada. Mazmun
// joriy bilan bir xil bo‘lsa (va tiklash emas) — 200 joriy. document jsonb matni, hash uning kanonik SHA-256’i.
func (s *Service) createVersion(ctx context.Context, a *access.Actor, corr string, sc scope, ifMatch int, document, hash string, restoredFrom *string) (int, *Version, error) {
	status, v, err := s.createVersionTx(ctx, a, corr, sc, ifMatch, document, hash, restoredFrom)
	if pgerr.IsUnique(err) { // parallel birinchi versiya yoki bir xil raqam: kimdir oldin yozdi
		return 0, nil, &httpx.APIError{Code: "conflict"}
	}
	return status, v, err
}

func (s *Service) createVersionTx(ctx context.Context, a *access.Actor, corr string, sc scope, ifMatch int, document, hash string, restoredFrom *string) (int, *Version, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, nil, err
	}
	defer tx.Rollback()
	var assignmentID, currentVersionID sql.NullString
	var currentNumber int
	err = tx.QueryRowContext(ctx, `SELECT id, version_id, version FROM policy_assignments WHERE `+scopeWhere+` FOR UPDATE`, sc.args()...).
		Scan(&assignmentID, &currentVersionID, &currentNumber)
	if err != nil && err != sql.ErrNoRows {
		return 0, nil, err
	}
	if ifMatch != currentNumber {
		return 0, nil, &httpx.APIError{Code: "conflict"}
	}
	if assignmentID.Valid && restoredFrom == nil {
		v, err := scanVersion(tx.QueryRowContext(ctx, `SELECT `+versionColumns+` FROM policy_versions v WHERE v.id = $1`, currentVersionID.String))
		if err != nil {
			return 0, nil, err
		}
		if v.ContentHash == hash {
			return http.StatusOK, v, nil
		}
	}
	now := s.now()
	v, err := scanVersion(tx.QueryRowContext(ctx, `INSERT INTO policy_versions AS v (organization_id, site_id, layer, lesson_id, version, document, content_hash, created_by, created_at, restored_from)
		VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10) RETURNING `+versionColumns,
		sc.organizationID, sc.siteID, sc.layer, sc.lessonID, currentNumber+1, document, hash, a.UserID, now, restoredFrom))
	if err != nil {
		return 0, nil, err
	}
	if assignmentID.Valid {
		_, err = tx.ExecContext(ctx, `UPDATE policy_assignments SET version_id = $1, version = $2, updated_at = $3 WHERE id = $4`, v.ID, v.Version, now, assignmentID.String)
	} else {
		_, err = tx.ExecContext(ctx, `INSERT INTO policy_assignments (organization_id, site_id, layer, lesson_id, version_id, version, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7)`, sc.organizationID, sc.siteID, sc.layer, sc.lessonID, v.ID, v.Version, now)
	}
	if err != nil {
		return 0, nil, err
	}
	action := "policy.lesson_changed"
	if sc.layer == "baseline" {
		action = "policy.baseline_changed"
	}
	err = audit.Write(ctx, tx, audit.Entry{OrganizationID: &sc.organizationID, SiteID: sc.siteID, ActorUserID: &a.UserID, Action: action,
		TargetType: "policy_version", TargetID: v.ID, Result: "succeeded",
		Details: a.Stamp(map[string]any{"version": v.Version, "lessonId": sc.lessonID, "restoredFrom": restoredFrom})}, corr)
	if err != nil {
		return 0, nil, err
	}
	return http.StatusCreated, v, tx.Commit()
}
