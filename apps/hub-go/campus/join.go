package campus

// campus-join.ts: kampus hub’ini markazga bog‘laydi. Ed25519 kalit faqat KeyFile’da (0600), token bilan claim,
// central_link. Kalit va token hech qayerga chiqarilmaydi.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// maxClaimAnswer markazning claim javobi: ikki qisqa maydon yoki xato konverti.
const maxClaimAnswer = 64 << 10

// ErrKeyExists mavjud kalit fayli (boshqa kalit bo‘lishi mumkin) hech qachon ustidan yozilmaydi.
var ErrKeyExists = errors.New("key file already exists")

// AlreadyJoined hub allaqachon bog‘langan.
type AlreadyJoined struct{ HubID string }

func (e AlreadyJoined) Error() string { return "already joined as campus hub " + e.HubID }

// Refused markaz 201 bermadi; matni holat va barqaror xato kodi.
type Refused struct{ Answer error }

func (e Refused) Error() string { return e.Answer.Error() }

// Joined markazning claim javobi (contracts `campusClaimResultSchema`).
type Joined struct{ HubID, OrganizationName string }

// Join claim’ni yuboradi va bog‘ni yozadi. Kalit yozilgandan keyingi har qanday muvaffaqiyatsizlik uni o‘chiradi,
// yarim bog‘ qolmaydi.
func Join(ctx context.Context, db *sql.DB, cfg Config, token string) (joined Joined, err error) {
	var hubID string
	switch err := db.QueryRowContext(ctx, `SELECT hub_id FROM central_link LIMIT 1`).Scan(&hubID); {
	case err == nil:
		return joined, AlreadyJoined{hubID}
	case !errors.Is(err, sql.ErrNoRows):
		return joined, err
	}
	// Claim’dan oldin: undan keyingi xato token sarflangan, bog‘siz hub qoldiradi. Tashkilot hali yo‘q bo‘lsa —
	// birinchi sinxronlash tick’i yaratadi.
	serviceUserID, err := existingServiceUser(ctx, db)
	if err != nil {
		return joined, err
	}
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		return joined, err
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return joined, err
	}
	spki, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return joined, err
	}
	file, err := os.OpenFile(cfg.KeyFile, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		return joined, ErrKeyExists
	}
	if err != nil {
		return joined, err
	}
	defer func() {
		if err != nil {
			os.Remove(cfg.KeyFile)
		}
	}()
	err = errors.Join(pem.Encode(file, &pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8}), file.Close())
	if err != nil {
		return joined, err
	}
	client, err := newClient(cfg.CentralURL, cfg.CA, time.Now)
	if err != nil {
		return joined, err
	}
	joined, err = client.claim(ctx, token, base64.RawURLEncoding.EncodeToString(spki))
	if err != nil {
		return joined, err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return joined, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `INSERT INTO central_link (id, hub_id, joined_at, service_user_id) VALUES (1, $1, $2, $3)`,
		joined.HubID, time.Now().UTC().Truncate(time.Millisecond), serviceUserID); err != nil {
		return joined, err
	}
	// Qayta bog‘langan kampus auditi yangi hub ID’si bilan boshidan yuboriladi.
	if _, err = tx.ExecContext(ctx, `UPDATE audit_events SET campus_pending = true WHERE campus_pending = false`); err != nil {
		return joined, err
	}
	err = tx.Commit()
	return joined, err
}

// existingServiceUser birinchi tashkilot uchun xizmat foydalanuvchisi; tashkilot yo‘q bo‘lsa NULL.
func existingServiceUser(ctx context.Context, db *sql.DB) (sql.NullString, error) {
	var none sql.NullString
	var organizationID string
	err := db.QueryRowContext(ctx, `SELECT id FROM organizations ORDER BY created_at LIMIT 1`).Scan(&organizationID)
	if errors.Is(err, sql.ErrNoRows) {
		return none, nil
	}
	if err != nil {
		return none, err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return none, err
	}
	defer tx.Rollback()
	userID, err := serviceUser(ctx, tx, organizationID, time.Now().UTC().Truncate(time.Millisecond))
	if err != nil {
		return none, err
	}
	return sql.NullString{String: userID, Valid: true}, tx.Commit()
}

// claim imzosiz POST /api/v1/campus/claim, faqat CENTRAL_CA ishonchi bilan.
func (c *client) claim(ctx context.Context, token, publicKey string) (Joined, error) {
	var joined Joined
	body, err := json.Marshal(map[string]string{"token": token, "publicKey": publicKey})
	if err != nil {
		return joined, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+"/api/v1/campus/claim", bytes.NewReader(body))
	if err != nil {
		return joined, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return joined, err
	}
	defer res.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(res.Body, maxClaimAnswer))
	if err != nil {
		return joined, err
	}
	if res.StatusCode != http.StatusCreated {
		parsed, _ := jsonord.Parse(answer)
		return joined, Refused{centralError(res.StatusCode, parsed)}
	}
	var result struct {
		HubID            string  `json:"hubId"`
		OrganizationName *string `json:"organizationName"`
	}
	if json.Unmarshal(answer, &result) != nil || !httpx.StrictUUID(result.HubID) || result.OrganizationName == nil {
		return joined, errors.New("central hub answered with an invalid claim result")
	}
	return Joined{result.HubID, *result.OrganizationName}, nil
}
