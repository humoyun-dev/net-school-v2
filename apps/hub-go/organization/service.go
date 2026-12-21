// Package organization saytlar, xonalar va xona o‘qituvchilari (apps/api/src/modules/organization).
package organization

import (
	"context"
	"database/sql"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
)

// Site maydon tartibi Nest `site()` dagidek (ETag shunga bog‘liq).
type Site struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	MeshDomainID *string `json:"meshDomainId"`
}

type Room struct {
	ID     string `json:"id"`
	SiteID string `json:"siteId"`
	Name   string `json:"name"`
}

type Teacher struct {
	UserID      string `json:"userId"`
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
}

// Service organization.service.ts. Har metod aktorni va correlation ID’ni oladi; rad etish audit’ga yozilib access.ErrDenied qaytadi.
type Service struct{ DB *sql.DB }

func (s *Service) deny(ctx context.Context, a *access.Actor, corr, action, targetType, targetID string, siteID *string) error {
	return access.Deny(ctx, s.DB, a, corr, action, audit.Target{TargetType: targetType, TargetID: targetID}, siteID)
}

func (s *Service) require(ctx context.Context, a *access.Actor, corr, action string, t access.Target, targetType, targetID string) error {
	return access.Require(ctx, s.DB, a, corr, action, t, audit.Target{TargetType: targetType, TargetID: targetID})
}

// uniqueName Nest `#unique`: tranzaksiya ichidagi unique buzilishi 409 name_taken.
func uniqueName(err error) error {
	if pgerr.IsUnique(err) {
		return &httpx.APIError{Code: "conflict", Message: "Name already exists", Reason: "name_taken"}
	}
	return err
}

func (s *Service) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func ok(ctx context.Context, tx *sql.Tx, a *access.Actor, corr, action, orgID, siteID, targetType, targetID string, details map[string]any) error {
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &orgID, SiteID: &siteID, ActorUserID: &a.UserID, Action: action,
		TargetType: targetType, TargetID: targetID, Result: "succeeded", Details: details}, corr)
}

// ListSites GET /sites: nom bo‘yicha, faqat site.read ruxsati borlar.
func (s *Service) ListSites(ctx context.Context, a *access.Actor) ([]Site, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT id, name, mesh_domain_id FROM sites WHERE organization_id = $1 ORDER BY name ASC`, a.OrganizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Site{}
	for rows.Next() {
		var site Site
		if err := rows.Scan(&site.ID, &site.Name, &site.MeshDomainID); err != nil {
			return nil, err
		}
		if access.Authorize(*a, "site.read", access.Target{OrganizationID: a.OrganizationID, SiteID: &site.ID}) {
			out = append(out, site)
		}
	}
	return out, rows.Err()
}

func (s *Service) CreateSite(ctx context.Context, a *access.Actor, corr, name string) (*Site, error) {
	if err := s.require(ctx, a, corr, "site.create", access.Target{OrganizationID: a.OrganizationID}, "site", name); err != nil {
		return nil, err
	}
	var out Site
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, `INSERT INTO sites (organization_id, name) VALUES ($1, $2) RETURNING id, name, mesh_domain_id`,
			a.OrganizationID, name).Scan(&out.ID, &out.Name, &out.MeshDomainID); err != nil {
			return err
		}
		return ok(ctx, tx, a, corr, "site.create", a.OrganizationID, out.ID, "site", out.ID, nil)
	})
	if err != nil {
		return nil, uniqueName(err)
	}
	return &out, nil
}

// site Nest `#site`: yaroqsiz, topilmagan va begona sayt bir xil rad etiladi (mavjudlik oshkor bo‘lmasin).
func (s *Service) site(ctx context.Context, a *access.Actor, corr, siteID, action string) (string, error) {
	if httpx.IsUUID(siteID) {
		var id string
		err := s.DB.QueryRowContext(ctx, `SELECT id FROM sites WHERE id = $1 AND organization_id = $2`, siteID, a.OrganizationID).Scan(&id)
		if err == nil {
			return id, nil
		}
		if err != sql.ErrNoRows {
			return "", err
		}
	}
	return "", s.deny(ctx, a, corr, action, "site", siteID, nil)
}

func (s *Service) RenameSite(ctx context.Context, a *access.Actor, corr, siteID, name string) (*Site, error) {
	id, err := s.site(ctx, a, corr, siteID, "site.update")
	if err != nil {
		return nil, err
	}
	if err := s.require(ctx, a, corr, "site.update", access.Target{OrganizationID: a.OrganizationID, SiteID: &id}, "site", id); err != nil {
		return nil, err
	}
	var out Site
	err = s.tx(ctx, func(tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, `UPDATE sites SET name = $1 WHERE id = $2 RETURNING id, name, mesh_domain_id`, name, id).
			Scan(&out.ID, &out.Name, &out.MeshDomainID); err != nil {
			return err
		}
		return ok(ctx, tx, a, corr, "site.update", a.OrganizationID, out.ID, "site", out.ID, nil)
	})
	if err != nil {
		return nil, uniqueName(err)
	}
	return &out, nil
}

// ListRooms GET /sites/:siteId/rooms: faqat room.read ruxsati borlar. Hech narsa ko‘rinmasa va site.read ham yo‘q bo‘lsa 403.
func (s *Service) ListRooms(ctx context.Context, a *access.Actor, corr, siteID string) ([]Room, error) {
	id, err := s.site(ctx, a, corr, siteID, "room.read")
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, site_id, name FROM rooms WHERE site_id = $1 ORDER BY name ASC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Room{}
	for rows.Next() {
		var r Room
		if err := rows.Scan(&r.ID, &r.SiteID, &r.Name); err != nil {
			return nil, err
		}
		if access.Authorize(*a, "room.read", access.Target{OrganizationID: a.OrganizationID, SiteID: &r.SiteID, RoomID: r.ID}) {
			out = append(out, r)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 && !access.Authorize(*a, "site.read", access.Target{OrganizationID: a.OrganizationID, SiteID: &id}) {
		return nil, s.deny(ctx, a, corr, "room.read", "site", siteID, &id)
	}
	return out, nil
}

func (s *Service) CreateRoom(ctx context.Context, a *access.Actor, corr, siteID, name string) (*Room, error) {
	id, err := s.site(ctx, a, corr, siteID, "room.create")
	if err != nil {
		return nil, err
	}
	if err := s.require(ctx, a, corr, "room.create", access.Target{OrganizationID: a.OrganizationID, SiteID: &id}, "site", id); err != nil {
		return nil, err
	}
	var out Room
	err = s.tx(ctx, func(tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, `INSERT INTO rooms (organization_id, site_id, name) VALUES ($1, $2, $3) RETURNING id, site_id, name`,
			a.OrganizationID, id, name).Scan(&out.ID, &out.SiteID, &out.Name); err != nil {
			return err
		}
		return ok(ctx, tx, a, corr, "room.create", a.OrganizationID, out.SiteID, "room", out.ID, nil)
	})
	if err != nil {
		return nil, uniqueName(err)
	}
	return &out, nil
}

// room Nest `#room`: begona yoki noma’lum xona ham 403. Qaytadi: xona va uning sayti.
func (s *Service) room(ctx context.Context, a *access.Actor, corr, roomID, action string) (id, siteID string, err error) {
	if httpx.IsUUID(roomID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, site_id FROM rooms WHERE id = $1 AND organization_id = $2`, roomID, a.OrganizationID).Scan(&id, &siteID)
		if err == nil || err != sql.ErrNoRows {
			return id, siteID, err
		}
	}
	return "", "", s.deny(ctx, a, corr, action, "room", roomID, nil)
}

// roomFor xonani topadi va action’ni xona nishoni bilan tekshiradi.
func (s *Service) roomFor(ctx context.Context, a *access.Actor, corr, roomID, action string) (id, siteID string, err error) {
	id, siteID, err = s.room(ctx, a, corr, roomID, action)
	if err != nil {
		return "", "", err
	}
	err = s.require(ctx, a, corr, action, access.Target{OrganizationID: a.OrganizationID, SiteID: &siteID, RoomID: id}, "room", id)
	return id, siteID, err
}

func (s *Service) UpdateRoom(ctx context.Context, a *access.Actor, corr, roomID, name string) (*Room, error) {
	id, _, err := s.roomFor(ctx, a, corr, roomID, "room.update")
	if err != nil {
		return nil, err
	}
	var out Room
	err = s.tx(ctx, func(tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, `UPDATE rooms SET name = $1 WHERE id = $2 RETURNING id, site_id, name`, name, id).
			Scan(&out.ID, &out.SiteID, &out.Name); err != nil {
			return err
		}
		return ok(ctx, tx, a, corr, "room.update", a.OrganizationID, out.SiteID, "room", out.ID, nil)
	})
	if err != nil {
		return nil, uniqueName(err)
	}
	return &out, nil
}

// ListTeachers GET /rooms/:roomId/teachers: ko‘rsatish nomi bo‘yicha.
func (s *Service) ListTeachers(ctx context.Context, a *access.Actor, corr, roomID string) ([]Teacher, error) {
	id, _, err := s.roomFor(ctx, a, corr, roomID, "room.assign_teacher")
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT u.id, u.username, u.display_name FROM room_memberships m
		JOIN users u ON u.id = m.user_id WHERE m.room_id = $1 ORDER BY u.display_name ASC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Teacher{}
	for rows.Next() {
		var t Teacher
		if err := rows.Scan(&t.UserID, &t.Username, &t.DisplayName); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// SetTeacher PUT va DELETE /rooms/:roomId/teachers/:userId. Audit’ga yo‘ldagi xom userId yoziladi.
func (s *Service) SetTeacher(ctx context.Context, a *access.Actor, corr, roomID, userID string, assigned bool) error {
	id, siteID, err := s.roomFor(ctx, a, corr, roomID, "room.assign_teacher")
	if err != nil {
		return err
	}
	notTeacher := &httpx.APIError{Code: "conflict", Message: "User is not a teacher in this site", Reason: "not_a_teacher"}
	if !httpx.IsUUID(userID) {
		return notTeacher
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		action := "room.unassign_teacher"
		if assigned {
			action = "room.assign_teacher"
			var teacher string
			err := tx.QueryRowContext(ctx, `SELECT u.id FROM users u JOIN role_assignments r ON r.user_id = u.id
				WHERE u.id = $1 AND u.organization_id = $2 AND r.role = 'teacher' AND r.site_id = $3`, userID, a.OrganizationID, siteID).Scan(&teacher)
			if err == sql.ErrNoRows {
				return notTeacher
			}
			if err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO room_memberships (organization_id, room_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
				a.OrganizationID, id, userID); err != nil {
				return err
			}
		} else if _, err := tx.ExecContext(ctx, `DELETE FROM room_memberships WHERE room_id = $1 AND user_id = $2`, id, userID); err != nil {
			return err
		}
		return ok(ctx, tx, a, corr, action, a.OrganizationID, siteID, "room", id, map[string]any{"userId": userID})
	})
}
