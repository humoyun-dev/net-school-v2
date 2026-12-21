// Package identity Nest yaratgan sessiya orqali v1 foydalanuvchi profilini o‘qiydi.
package identity

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
	"unicode/utf16"

	"github.com/lib/pq"
)

type UserSummary struct {
	ID                 string `json:"id"`
	Username           string `json:"username"`
	DisplayName        string `json:"displayName"`
	MustChangePassword bool   `json:"mustChangePassword"`
}

type Assignment struct {
	Role   string  `json:"role"`
	SiteID *string `json:"siteId"`
}

type Profile struct {
	User           UserSummary  `json:"user"`
	OrganizationID string       `json:"organizationId"`
	Assignments    []Assignment `json:"assignments"`
	RoomIDs        []string     `json:"roomIds"`
}

// LoadProfile yaroqsiz sessiya uchun nil, nil qaytaradi. Token Nest'dagi kabi
// UTF-8 baytlarida xeshlanadi, JS uzunlik chegarasi esa UTF-16 birliklarida.
func LoadProfile(ctx context.Context, db *sql.DB, token string) (*Profile, error) {
	const maxUnits = 128
	if token == "" || len(token) > 3*maxUnits || (len(token) > maxUnits && len(utf16.Encode([]rune(token))) > maxUnits) {
		return nil, nil
	}
	hash := sha256.Sum256([]byte(token))
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var sessionID, userID string
	var lastSeen, expires time.Time
	err = tx.QueryRowContext(ctx, `
		SELECT id, user_id, last_seen_at, expires_at FROM auth_sessions
		WHERE token_hash = $1 FOR UPDATE`, hash[:]).Scan(&sessionID, &userID, &lastSeen, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	// Qulfni kutish paytida o‘zgargan rol va xonalar keyingi SELECT'da ko‘rinadi.
	profile, err := readProfile(ctx, tx, userID)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Truncate(time.Millisecond)
	idle := now.Sub(lastSeen.Truncate(time.Millisecond))
	switch {
	case profile == nil || !now.Before(expires.Truncate(time.Millisecond)) || idle >= 2*time.Hour:
		profile = nil
		_, err = tx.ExecContext(ctx, "DELETE FROM auth_sessions WHERE id = $1", sessionID)
	case idle >= time.Minute:
		_, err = tx.ExecContext(ctx, "UPDATE auth_sessions SET last_seen_at = $2 WHERE id = $1", sessionID, now)
	}
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return profile, nil
}

func readProfile(ctx context.Context, tx *sql.Tx, userID string) (*Profile, error) {
	var p Profile
	var assignments []byte
	err := tx.QueryRowContext(ctx, `
		SELECT u.id, u.username, u.display_name, u.must_change_password, u.organization_id,
			COALESCE((SELECT json_agg(json_build_object('role', role, 'siteId', site_id))
				FROM role_assignments WHERE user_id = u.id), '[]'::json),
			ARRAY(SELECT room_id FROM room_memberships WHERE user_id = u.id)
		FROM users u WHERE u.id = $1 AND u.disabled_at IS NULL`, userID).
		Scan(&p.User.ID, &p.User.Username, &p.User.DisplayName, &p.User.MustChangePassword,
			&p.OrganizationID, &assignments, pq.Array(&p.RoomIDs))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(assignments, &p.Assignments); err != nil {
		return nil, err
	}
	return &p, nil
}
