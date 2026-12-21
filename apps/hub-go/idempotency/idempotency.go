// Package idempotency Idempotency-Key saqlovchisi (apps/api/src/common/idempotency.ts ning Go ko‘rinishi).
// Spec §9: takroriy so‘rov yangi mutatsiya yaratmaydi.
package idempotency

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
	"github.com/lib/pq"
)

// TTL saqlangan javob shuncha vaqt takrorlanadi.
const TTL = 24 * time.Hour

// ConflictMessage ErrConflict uchun 409 conflict matni.
const ConflictMessage = "Idempotency-Key was used with a different request"

// ErrConflict kalit boshqa tana bilan ishlatilgan (yoki ikkinchi so‘rov hali tugallanmagan javobni topdi): 409 conflict.
var ErrConflict = errors.New("idempotency: " + ConflictMessage)

var now = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }

// contracts idempotencyKeySchema.
var keyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)

// KeyOf sarlavhadan kalitni oladi. Express takroriy sarlavhalarni ", " bilan birlashtiradi, shuning uchun ular yaroqsiz.
// ok=false bo‘lsa handler `400 validation_failed "Idempotency-Key header is required"` qaytaradi.
func KeyOf(h http.Header) (key string, ok bool) {
	key = strings.Join(h.Values("Idempotency-Key"), ", ")
	return key, keyPattern.MatchString(key)
}

// Stored saqlangan javob. Body jsonb’dan o‘qilgani uchun kalitlari jsonb tartibida (Nest ham shunday qaytaradi).
type Stored struct {
	Status int
	Body   json.RawMessage
}

func hashRequest(request any) (string, error) {
	text, err := canonjson.Canonical(request)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:]), nil
}

type row struct {
	hash    string
	status  sql.NullInt32
	body    sql.NullString
	created time.Time
}

func load(ctx context.Context, db *sql.DB, actorUserID, scope, key string) (*row, error) {
	var r row
	err := db.QueryRowContext(ctx, `
		SELECT request_hash, response_status, response_body::text, created_at FROM idempotency_keys
		WHERE actor_user_id = $1 AND scope = $2 AND key = $3`, actorUserID, scope, key).
		Scan(&r.hash, &r.status, &r.body, &r.created)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &r, err
}

func (r *row) stored() (*Stored, error) {
	body := json.RawMessage("null")
	if r.body.Valid {
		var compact bytes.Buffer
		if err := json.Compact(&compact, []byte(r.body.String)); err != nil {
			return nil, err
		}
		body = compact.Bytes()
	}
	return &Stored{Status: int(r.status.Int32), Body: body}, nil
}

// Replay ish boshlanishidan oldin chaqiriladi (masalan a’zolik tekshiruvi takroriy so‘rovni rad etmasligi uchun).
// Saqlangan javob bo‘lmasa yoki muddati o‘tgan bo‘lsa nil; kalit boshqa tana bilan kelsa ErrConflict.
func Replay(ctx context.Context, db *sql.DB, actorUserID, scope, key string, request any) (*Stored, error) {
	r, err := load(ctx, db, actorUserID, scope, key)
	if err != nil || r == nil || !r.created.After(now().Add(-TTL)) || !r.status.Valid {
		return nil, err
	}
	hash, err := hashRequest(request)
	if err != nil {
		return nil, err
	}
	if r.hash != hash {
		return nil, ErrConflict
	}
	return r.stored()
}

// Run kalit qatorini ish bilan bitta tranzaksiyada yozadi: commit bo‘lmasa kalit saqlanmaydi (xato javoblar keshlanmaydi).
// Parallel so‘rov birinchi so‘rovning commit’ini kutadi va saqlangan javobni oladi (hash mos kelsa), aks holda ErrConflict.
func Run(ctx context.Context, db *sql.DB, actorUserID, scope, key string, request any, status int,
	work func(*sql.Tx) (any, error)) (int, json.RawMessage, error) {
	hash, err := hashRequest(request)
	if err != nil {
		return 0, nil, err
	}
	at := now()
	body, err := runTx(ctx, db, actorUserID, scope, key, hash, at, status, work)
	var pgErr *pq.Error
	if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.Constraint == "idempotency_keys_pk" {
		// Faqat kalitning o‘z PK’si; ish ichidagi boshqa unique xatolari o‘zicha qoladi.
		r, err := load(ctx, db, actorUserID, scope, key)
		if err != nil {
			return 0, nil, err
		}
		if r == nil || r.hash != hash || !r.status.Valid {
			return 0, nil, ErrConflict
		}
		stored, err := r.stored()
		if err != nil {
			return 0, nil, err
		}
		return stored.Status, stored.Body, nil
	}
	return status, body, err
}

func runTx(ctx context.Context, db *sql.DB, actorUserID, scope, key, hash string, at time.Time, status int,
	work func(*sql.Tx) (any, error)) (json.RawMessage, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM idempotency_keys WHERE actor_user_id = $1 AND scope = $2 AND key = $3 AND created_at <= $4`,
		actorUserID, scope, key, at.Add(-TTL)); err != nil {
		return nil, err
	}
	// Birinchi yozuv: parallel so‘rov shu qatorda kutadi, commit’dan keyin unique xatosini oladi.
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO idempotency_keys (actor_user_id, scope, key, request_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
		actorUserID, scope, key, hash, at); err != nil {
		return nil, err
	}
	result, err := work(tx)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(result); err != nil {
		return nil, err
	}
	body := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if _, err := tx.ExecContext(ctx, `
		UPDATE idempotency_keys SET response_status = $4, response_body = $5::jsonb
		WHERE actor_user_id = $1 AND scope = $2 AND key = $3`,
		actorUserID, scope, key, status, string(body)); err != nil {
		return nil, err
	}
	return body, tx.Commit()
}
