// Package enrollments qurilmani ro‘yxatdan o‘tkazish (apps/api/src/modules/devices/enrollments.*): bir martalik va
// ko‘p martalik (ChromeOS, Windows xona) tokenlar va qurilma tomonidagi claim.
package enrollments

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
)

const (
	defaultTTL = 60 * time.Minute
	// Xonani aylanib chiqish vaqt oladi: batch tokenlari bir sutka yashaydi.
	batchTTL = 1440 * time.Minute
	day      = 24 * time.Hour
	// heartbeatIntervalSeconds domain HEARTBEAT_INTERVAL_MS / 1000.
	heartbeatIntervalSeconds = 10
)

// Service enrollments.service.ts. Now nil bo‘lsa soat vaqti; Throttle CLAIM_THROTTLE (IP bo‘yicha 30/daqiqa).
type Service struct {
	DB       *sql.DB
	Now      func() time.Time
	Throttle *identity.Throttle
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Enrollment contracts `enrollmentSchema`; maydon tartibi Nest `#view` dagidek.
type Enrollment struct {
	ID        string     `json:"id"`
	SiteID    string     `json:"siteId"`
	RoomID    *string    `json:"roomId"`
	Status    string     `json:"status"`
	ExpiresAt httpx.Time `json:"expiresAt"`
	CreatedAt httpx.Time `json:"createdAt"`
	DeviceID  *string    `json:"deviceId"`
}

// CreatedEnrollment `{ ...view, token }`: token faqat shu javobda bir marta qaytadi.
type CreatedEnrollment struct {
	Enrollment
	Token string `json:"token"`
}

// Token contracts `chromeosTokenSchema`; maydon tartibi Nest `#chromeosView` dagidek.
type Token struct {
	ID         string     `json:"id"`
	SiteID     string     `json:"siteId"`
	RoomID     *string    `json:"roomId"`
	Status     string     `json:"status"`
	MaxDevices *int64     `json:"maxDevices"`
	Platform   string     `json:"platform"`
	ExpiresAt  httpx.Time `json:"expiresAt"`
	CreatedAt  httpx.Time `json:"createdAt"`
}

type CreatedToken struct {
	Token
	Value string `json:"token"`
}

// CreateInput create, batch va chromeos so‘rovlarining umumiy qismi.
type CreateInput struct {
	SiteID string
	RoomID *string
	// TTL berilmagan bo‘lsa 0 (har yo‘lning o‘z standarti).
	TTL        time.Duration
	Count      int
	MaxDevices *int64
	Platform   string
}

type site struct{ id, organizationID string }

func hashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

func newToken(prefix string) string {
	b := make([]byte, 32)
	rand.Read(b)
	return prefix + base64.RawURLEncoding.EncodeToString(b)
}

// siteOf Nest `#site`: topilmagan, yaroqsiz va begona sayt bir xil rad etiladi.
func (s *Service) siteOf(ctx context.Context, a *access.Actor, corr, siteID string) (*site, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	var st site
	err := sql.ErrNoRows
	if httpx.IsUUID(siteID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id FROM sites WHERE id = $1 AND organization_id = $2`, siteID, a.OrganizationID).
			Scan(&st.id, &st.organizationID)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, s.DB, a, corr, "device.enroll", audit.Target{TargetType: "site", TargetID: siteID}, nil)
	}
	return &st, err
}

// requireEnroll site’da `device.enroll`.
func (s *Service) requireEnroll(ctx context.Context, a *access.Actor, corr string, st *site) error {
	return access.Require(ctx, s.DB, a, corr, "device.enroll", access.Target{OrganizationID: st.organizationID, SiteID: &st.id},
		audit.Target{TargetType: "site", TargetID: st.id})
}

// target Nest `#target`: site, xona va ruxsat — tranzaksiyadan oldin.
func (s *Service) target(ctx context.Context, a *access.Actor, corr string, in CreateInput) (*site, error) {
	st, err := s.siteOf(ctx, a, corr, in.SiteID)
	if err != nil {
		return nil, err
	}
	if in.RoomID != nil {
		var id string
		err := s.DB.QueryRowContext(ctx, `SELECT id FROM rooms WHERE id = $1 AND site_id = $2`, *in.RoomID, st.id).Scan(&id)
		if err == sql.ErrNoRows {
			return nil, access.Deny(ctx, s.DB, a, corr, "device.enroll", audit.Target{TargetType: "room", TargetID: *in.RoomID}, &st.id)
		}
		if err != nil {
			return nil, err
		}
	}
	return st, s.requireEnroll(ctx, a, corr, st)
}

func (s *Service) view(id, siteID string, roomID *string, expires, created time.Time, claimed, revoked sql.NullTime, deviceID *string) Enrollment {
	status := "pending"
	switch {
	case revoked.Valid:
		status = "revoked"
	case claimed.Valid:
		status = "claimed"
	case !expires.After(s.now()):
		status = "expired"
	}
	return Enrollment{ID: id, SiteID: siteID, RoomID: roomID, Status: status, ExpiresAt: httpx.Time(expires), CreatedAt: httpx.Time(created), DeviceID: deviceID}
}

// insert Nest `#insert`: bir martalik `nse_` tokeni.
func (s *Service) insert(ctx context.Context, tx *sql.Tx, a *access.Actor, st *site, roomID *string, ttl time.Duration) (CreatedEnrollment, error) {
	token := newToken("nse_")
	now := s.now()
	var id string
	err := tx.QueryRowContext(ctx, `INSERT INTO enrollments (organization_id, site_id, room_id, token_hash, created_by, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, st.organizationID, st.id, roomID, hashToken(token), a.UserID, now, now.Add(ttl)).Scan(&id)
	if err != nil {
		return CreatedEnrollment{}, err
	}
	return CreatedEnrollment{s.view(id, st.id, roomID, now.Add(ttl), now, sql.NullTime{}, sql.NullTime{}, nil), token}, nil
}

func inTx[T any](ctx context.Context, db *sql.DB, work func(*sql.Tx) (T, error)) (T, error) {
	var zero T
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return zero, err
	}
	defer tx.Rollback()
	out, err := work(tx)
	if err != nil {
		return zero, err
	}
	return out, tx.Commit()
}

// Create POST /enrollments.
func (s *Service) Create(ctx context.Context, a *access.Actor, corr string, in CreateInput) (*CreatedEnrollment, error) {
	st, err := s.target(ctx, a, corr, in)
	if err != nil {
		return nil, err
	}
	ttl := in.TTL
	if ttl == 0 {
		ttl = defaultTTL
	}
	return inTx(ctx, s.DB, func(tx *sql.Tx) (*CreatedEnrollment, error) {
		made, err := s.insert(ctx, tx, a, st, in.RoomID, ttl)
		if err != nil {
			return nil, err
		}
		err = audit.Write(ctx, tx, audit.Entry{OrganizationID: &st.organizationID, SiteID: &st.id, ActorUserID: &a.UserID,
			Action: "enrollment.create", TargetType: "enrollment", TargetID: made.ID, Result: "succeeded",
			Details: map[string]any{"roomId": made.RoomID, "expiresAt": made.ExpiresAt}}, corr)
		return &made, err
	})
}

// CreateBatch POST /enrollments/batch.
func (s *Service) CreateBatch(ctx context.Context, a *access.Actor, corr string, in CreateInput) ([]CreatedEnrollment, error) {
	st, err := s.target(ctx, a, corr, in)
	if err != nil {
		return nil, err
	}
	ttl := in.TTL
	if ttl == 0 {
		ttl = batchTTL
	}
	return inTx(ctx, s.DB, func(tx *sql.Tx) ([]CreatedEnrollment, error) {
		made := make([]CreatedEnrollment, 0, in.Count)
		ids := make([]string, 0, in.Count)
		for range in.Count {
			e, err := s.insert(ctx, tx, a, st, in.RoomID, ttl)
			if err != nil {
				return nil, err
			}
			made, ids = append(made, e), append(ids, e.ID)
		}
		// 60 ta id audit chegarasiga (4 KB) sig‘adi.
		err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &st.organizationID, SiteID: &st.id, ActorUserID: &a.UserID,
			Action: "enrollment.create_batch", TargetType: "site", TargetID: st.id, Result: "succeeded",
			Details: map[string]any{"count": len(made), "roomId": in.RoomID, "expiresAt": made[0].ExpiresAt, "enrollmentIds": ids}}, corr)
		return made, err
	})
}

// List GET /sites/:siteId/enrollments: eng yangisi avval, 500 tagacha.
func (s *Service) List(ctx context.Context, a *access.Actor, corr, siteID string) ([]Enrollment, error) {
	st, err := s.siteOf(ctx, a, corr, siteID)
	if err != nil {
		return nil, err
	}
	if err := s.requireEnroll(ctx, a, corr, st); err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, site_id, room_id, expires_at, created_at, claimed_at, revoked_at, device_id
		FROM enrollments WHERE site_id = $1 ORDER BY created_at DESC LIMIT 500`, st.id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Enrollment{}
	for rows.Next() {
		var id, site string
		var room, device *string
		var expires, created time.Time
		var claimed, revoked sql.NullTime
		if err := rows.Scan(&id, &site, &room, &expires, &created, &claimed, &revoked, &device); err != nil {
			return nil, err
		}
		out = append(out, s.view(id, site, room, expires, created, claimed, revoked, device))
	}
	return out, rows.Err()
}

// Revoke DELETE /enrollments/:enrollmentId: faqat kutilayotgan (sarflanmagan, bekor qilinmagan, muddati o‘tmagan) token.
func (s *Service) Revoke(ctx context.Context, a *access.Actor, corr, enrollmentID string) error {
	if a == nil {
		return access.ErrUnauthenticated
	}
	var id, org, siteID string
	err := sql.ErrNoRows
	if httpx.IsUUID(enrollmentID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id FROM enrollments WHERE id = $1 AND organization_id = $2`,
			enrollmentID, a.OrganizationID).Scan(&id, &org, &siteID)
	}
	if err == sql.ErrNoRows {
		return access.Deny(ctx, s.DB, a, corr, "device.enroll", audit.Target{TargetType: "enrollment", TargetID: enrollmentID}, nil)
	}
	if err != nil {
		return err
	}
	if err := access.Require(ctx, s.DB, a, corr, "device.enroll", access.Target{OrganizationID: org, SiteID: &siteID},
		audit.Target{TargetType: "enrollment", TargetID: id}); err != nil {
		return err
	}
	now := s.now()
	_, err = inTx(ctx, s.DB, func(tx *sql.Tx) (struct{}, error) {
		err := tx.QueryRowContext(ctx, `UPDATE enrollments SET revoked_at = $2
			WHERE id = $1 AND claimed_at IS NULL AND revoked_at IS NULL AND expires_at > $2 RETURNING id`, id, now).Scan(&id)
		if err == sql.ErrNoRows {
			return struct{}{}, &httpx.APIError{Code: "conflict", Message: "Enrollment is not pending", Reason: "enrollment_not_pending"}
		}
		if err != nil {
			return struct{}{}, err
		}
		return struct{}{}, audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &siteID, ActorUserID: &a.UserID,
			Action: "enrollment.revoke", TargetType: "enrollment", TargetID: id, Result: "succeeded"}, corr)
	})
	return err
}

const tokenColumns = `id, organization_id, site_id, room_id, revoked_at, max_devices, platform, expires_at, created_at`

func (s *Service) scanToken(row interface{ Scan(...any) error }) (Token, string, sql.NullTime, error) {
	var t Token
	var org string
	var revoked sql.NullTime
	var expires, created time.Time
	if err := row.Scan(&t.ID, &org, &t.SiteID, &t.RoomID, &revoked, &t.MaxDevices, &t.Platform, &expires, &created); err != nil {
		return t, "", revoked, err
	}
	t.ExpiresAt, t.CreatedAt = httpx.Time(expires), httpx.Time(created)
	switch {
	case revoked.Valid:
		t.Status = "revoked"
	case !expires.After(s.now()):
		t.Status = "expired"
	default:
		t.Status = "active"
	}
	if t.Platform != "windows" {
		t.Platform = "chromeos"
	}
	return t, org, revoked, nil
}

// CreateChromeos POST /enrollments/chromeos: ko‘p martalik `nsk_` tokeni (ChromeOS yoki Windows xona tokeni).
func (s *Service) CreateChromeos(ctx context.Context, a *access.Actor, corr string, in CreateInput) (*CreatedToken, error) {
	st, err := s.target(ctx, a, corr, in)
	if err != nil {
		return nil, err
	}
	token := newToken("nsk_")
	return inTx(ctx, s.DB, func(tx *sql.Tx) (*CreatedToken, error) {
		now := s.now()
		t, _, _, err := s.scanToken(tx.QueryRowContext(ctx, `INSERT INTO chromeos_enrollment_tokens
			(organization_id, site_id, room_id, token_hash, created_by, created_at, expires_at, max_devices, platform)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING `+tokenColumns,
			st.organizationID, st.id, in.RoomID, hashToken(token), a.UserID, now, now.Add(in.TTL), in.MaxDevices, in.Platform))
		if err != nil {
			return nil, err
		}
		err = audit.Write(ctx, tx, audit.Entry{OrganizationID: &st.organizationID, SiteID: &st.id, ActorUserID: &a.UserID,
			Action: "chromeos_token.create", TargetType: "enrollment", TargetID: t.ID, Result: "succeeded",
			Details: map[string]any{"roomId": t.RoomID, "expiresAt": t.ExpiresAt, "maxDevices": t.MaxDevices, "platform": t.Platform}}, corr)
		return &CreatedToken{t, token}, err
	})
}

// ListChromeos GET /sites/:siteId/enrollments/chromeos.
func (s *Service) ListChromeos(ctx context.Context, a *access.Actor, corr, siteID string) ([]Token, error) {
	st, err := s.siteOf(ctx, a, corr, siteID)
	if err != nil {
		return nil, err
	}
	if err := s.requireEnroll(ctx, a, corr, st); err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT `+tokenColumns+` FROM chromeos_enrollment_tokens WHERE site_id = $1
		ORDER BY created_at DESC LIMIT 500`, st.id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Token{}
	for rows.Next() {
		t, _, _, err := s.scanToken(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// RevokeChromeos POST /enrollments/chromeos/:tokenId/revoke: qurilmalar o‘chirilmaydi, faqat yangi claim’lar to‘xtaydi.
func (s *Service) RevokeChromeos(ctx context.Context, a *access.Actor, corr, tokenID string) error {
	if a == nil {
		return access.ErrUnauthenticated
	}
	var id, org, siteID string
	err := sql.ErrNoRows
	if httpx.IsUUID(tokenID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id FROM chromeos_enrollment_tokens WHERE id = $1 AND organization_id = $2`,
			tokenID, a.OrganizationID).Scan(&id, &org, &siteID)
	}
	if err == sql.ErrNoRows {
		return access.Deny(ctx, s.DB, a, corr, "device.enroll", audit.Target{TargetType: "enrollment", TargetID: tokenID}, nil)
	}
	if err != nil {
		return err
	}
	if err := access.Require(ctx, s.DB, a, corr, "device.enroll", access.Target{OrganizationID: org, SiteID: &siteID},
		audit.Target{TargetType: "enrollment", TargetID: id}); err != nil {
		return err
	}
	_, err = inTx(ctx, s.DB, func(tx *sql.Tx) (struct{}, error) {
		err := tx.QueryRowContext(ctx, `UPDATE chromeos_enrollment_tokens SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
			id, s.now()).Scan(&id)
		if err == sql.ErrNoRows {
			return struct{}{}, &httpx.APIError{Code: "conflict", Message: "Enrollment is not pending", Reason: "enrollment_not_pending"}
		}
		if err != nil {
			return struct{}{}, err
		}
		return struct{}{}, audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &siteID, ActorUserID: &a.UserID,
			Action: "chromeos_token.revoke", TargetType: "enrollment", TargetID: id, Result: "succeeded"}, corr)
	})
	return err
}
