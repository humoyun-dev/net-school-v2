package identity

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"time"
)

// sessionAbsolute sessiya.ts dagi SESSION_ABSOLUTE_MS. Bo‘sh turish chegarasi (2 soat) LoadSession’da.
const sessionAbsolute = 12 * time.Hour

// CreateSession Nest SessionService.create: brauzerga tasodifiy token, bazaga uning SHA-256 xeshi.
func CreateSession(ctx context.Context, tx *sql.Tx, userID string, now time.Time) (string, error) {
	raw := make([]byte, 32)
	rand.Read(raw)
	token := base64.RawURLEncoding.EncodeToString(raw)
	hash := sha256.Sum256([]byte(token))
	_, err := tx.ExecContext(ctx, `
		INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at) VALUES ($1, $2, $3, $4)`,
		userID, hash[:], now, now.Add(sessionAbsolute))
	return token, err
}

// RevokeSessions foydalanuvchining sessiyalarini o‘chiradi; exceptID bo‘sh bo‘lmasa shu sessiya qoladi.
func RevokeSessions(ctx context.Context, tx *sql.Tx, userID, exceptID string) error {
	if exceptID == "" {
		_, err := tx.ExecContext(ctx, "DELETE FROM auth_sessions WHERE user_id = $1", userID)
		return err
	}
	_, err := tx.ExecContext(ctx, "DELETE FROM auth_sessions WHERE user_id = $1 AND id <> $2", userID, exceptID)
	return err
}

// SessionCookie va ClearedSessionCookie sessions.ts bilan bir xil.
func SessionCookie(token string) string {
	return "__Host-ns_sid=" + token + "; Path=/; HttpOnly; Secure; SameSite=Strict"
}

func ClearedSessionCookie() string {
	return "__Host-ns_sid=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0"
}
