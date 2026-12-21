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

// Service policy.service.ts ning dars qatlami (GET va PUT /lessons/:lessonId/policy). Now nil bo‘lsa soat vaqti.
// shortcut: bazaviy qatlam va qurilmaga berish Task 12 da; markaz aktori (centralActor) audit’i Task 14 (kampus) da.
type Service struct {
	DB  *sql.DB
	Now func() time.Time
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().Truncate(time.Millisecond)
	}
	return time.Now().Truncate(time.Millisecond)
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

type lessonScope struct {
	organizationID, siteID, lessonID string
	active                           bool
}

// scope Nest `#lessonScope`: topilmagan, yaroqsiz va begona dars bir xil rad etiladi.
func (s *Service) scope(ctx context.Context, a *access.Actor, corr, lessonID, action string) (*lessonScope, error) {
	on := audit.Target{TargetType: "lesson", TargetID: lessonID}
	if httpx.IsUUID(lessonID) {
		var sc lessonScope
		var room, teacher, status string
		err := s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, teacher_user_id, status FROM lessons WHERE id = $1 AND organization_id = $2`,
			lessonID, a.OrganizationID).Scan(&sc.lessonID, &sc.organizationID, &sc.siteID, &room, &teacher, &status)
		switch {
		case err == nil:
			target := access.Target{OrganizationID: sc.organizationID, SiteID: &sc.siteID, RoomID: room, OwnerUserID: teacher}
			if err := access.Require(ctx, s.DB, a, corr, action, target, on); err != nil {
				return nil, err
			}
			sc.active = status == "active"
			return &sc, nil
		case err != sql.ErrNoRows:
			return nil, err
		}
	}
	return nil, access.Deny(ctx, s.DB, a, corr, action, on, nil)
}

// GetLesson GET /lessons/:lessonId/policy: joriy versiya yoki nil.
func (s *Service) GetLesson(ctx context.Context, a *access.Actor, corr, lessonID string) (*Version, error) {
	sc, err := s.scope(ctx, a, corr, lessonID, "lesson.read")
	if err != nil {
		return nil, err
	}
	v, err := scanVersion(s.DB.QueryRowContext(ctx, `SELECT `+versionColumns+` FROM policy_assignments a JOIN policy_versions v ON v.id = a.version_id
		WHERE a.organization_id = $1 AND a.site_id = $2 AND a.layer = 'lesson' AND a.lesson_id = $3 LIMIT 1`, sc.organizationID, sc.siteID, sc.lessonID))
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return v, err
}

// PutLesson PUT /lessons/:lessonId/policy (If-Match: joriy versiya | 0). Qaytadi: 201 yangi yoki 200 joriy (mazmun bir xil).
func (s *Service) PutLesson(ctx context.Context, a *access.Actor, corr, lessonID string, ifMatch int, doc LessonDocument) (int, *Version, error) {
	sc, err := s.scope(ctx, a, corr, lessonID, "lesson.policy")
	if err != nil {
		return 0, nil, err
	}
	// Tugagan darsning qatlami qurilmaga berilmaydi.
	if !sc.active {
		return 0, nil, &httpx.APIError{Code: "conflict"}
	}
	status, v, err := s.createVersion(ctx, a, corr, sc, ifMatch, doc)
	if pgerr.IsUnique(err) { // parallel birinchi versiya yoki bir xil raqam: kimdir oldin yozdi
		return 0, nil, &httpx.APIError{Code: "conflict"}
	}
	return status, v, err
}

func (s *Service) createVersion(ctx context.Context, a *access.Actor, corr string, sc *lessonScope, ifMatch int, doc LessonDocument) (int, *Version, error) {
	hash := doc.Hash()
	body, err := jsonord.Marshal(doc)
	if err != nil {
		return 0, nil, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, nil, err
	}
	defer tx.Rollback()
	var assignmentID, currentVersionID sql.NullString
	var current int
	err = tx.QueryRowContext(ctx, `SELECT id, version_id, version FROM policy_assignments
		WHERE organization_id = $1 AND site_id = $2 AND layer = 'lesson' AND lesson_id = $3 FOR UPDATE`, sc.organizationID, sc.siteID, sc.lessonID).
		Scan(&assignmentID, &currentVersionID, &current)
	if err != nil && err != sql.ErrNoRows {
		return 0, nil, err
	}
	if ifMatch != current {
		return 0, nil, &httpx.APIError{Code: "conflict"}
	}
	if assignmentID.Valid {
		v, err := scanVersion(tx.QueryRowContext(ctx, `SELECT `+versionColumns+` FROM policy_versions v WHERE v.id = $1`, currentVersionID.String))
		if err != nil {
			return 0, nil, err
		}
		if v.ContentHash == hash {
			return http.StatusOK, v, nil
		}
	}
	now := s.now()
	v, err := scanVersion(tx.QueryRowContext(ctx, `INSERT INTO policy_versions AS v (organization_id, site_id, layer, lesson_id, version, document, content_hash, created_by, created_at)
		VALUES ($1, $2, 'lesson', $3, $4, $5::jsonb, $6, $7, $8) RETURNING `+versionColumns,
		sc.organizationID, sc.siteID, sc.lessonID, current+1, string(body), hash, a.UserID, now))
	if err != nil {
		return 0, nil, err
	}
	if assignmentID.Valid {
		_, err = tx.ExecContext(ctx, `UPDATE policy_assignments SET version_id = $1, version = $2, updated_at = $3 WHERE id = $4`, v.ID, v.Version, now, assignmentID.String)
	} else {
		_, err = tx.ExecContext(ctx, `INSERT INTO policy_assignments (organization_id, site_id, layer, lesson_id, version_id, version, updated_at)
			VALUES ($1, $2, 'lesson', $3, $4, $5, $6)`, sc.organizationID, sc.siteID, sc.lessonID, v.ID, v.Version, now)
	}
	if err != nil {
		return 0, nil, err
	}
	err = audit.Write(ctx, tx, audit.Entry{OrganizationID: &sc.organizationID, SiteID: &sc.siteID, ActorUserID: &a.UserID, Action: "policy.lesson_changed",
		TargetType: "policy_version", TargetID: v.ID, Result: "succeeded",
		Details: map[string]any{"version": v.Version, "lessonId": sc.lessonID, "restoredFrom": nil}}, corr)
	if err != nil {
		return 0, nil, err
	}
	return http.StatusCreated, v, tx.Commit()
}
