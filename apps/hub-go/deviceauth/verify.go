// Package deviceauth ADR 0005 bo‘yicha Companion so‘rovini tekshiradi.
package deviceauth

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var ErrUnauthenticated = errors.New("unauthenticated")

type Device struct {
	ID, OrganizationID, SiteID, KeyFingerprint string
}

var (
	deviceID  = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	timestamp = regexp.MustCompile(`^[0-9]{1,16}$`)
)

// Sarlavha berilmagandagina standart qiymat ishlaydi. Takroriy qiymat yaroqsiz.
func singleHeader(headers http.Header, name, fallback string) string {
	value := fallback
	seen := false
	for key, values := range headers {
		if strings.EqualFold(key, name) {
			if seen || len(values) != 1 {
				return ""
			}
			value, seen = values[0], true
		}
	}
	return value
}

func validSignature(der []byte, method, uri, stamp string, body, signature []byte) bool {
	key, err := x509.ParsePKIXPublicKey(der)
	public, ok := key.(ed25519.PublicKey)
	if err != nil || !ok {
		return false
	}
	input := fmt.Sprintf("NSDEV1\n%s\n%s\n%s\n%x", method, uri, stamp, sha256.Sum256(body))
	return ed25519.Verify(public, []byte(input), signature)
}

func lookupError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthenticated
	}
	return err
}

// Verify tananing HTTP dan o‘qilgan asl baytlarini kutadi. NestJS bilan bir xil
// hisoblagich faqat imzo tasdiqlangandan so‘ng atomik yangilanadi.
func Verify(ctx context.Context, db *sql.DB, r *http.Request, body []byte, now time.Time) (Device, error) {
	if singleHeader(r.Header, "X-Ns-Signer", "companion") != "companion" || r.RequestURI == "" ||
		(r.ContentLength > 0 && r.ContentLength != int64(len(body))) {
		return Device{}, ErrUnauthenticated
	}
	id := singleHeader(r.Header, "X-Ns-Device-Id", "")
	stamp := singleHeader(r.Header, "X-Ns-Timestamp", "")
	if !deviceID.MatchString(id) || !timestamp.MatchString(stamp) {
		return Device{}, ErrUnauthenticated
	}
	ms, _ := strconv.ParseInt(stamp, 10, 64) // 1–16 ta o‘nlik raqam int64 ga sig‘adi.
	if now.UnixMilli() < ms-30_000 || now.UnixMilli() > ms+30_000 {
		return Device{}, ErrUnauthenticated
	}
	encoded := singleHeader(r.Header, "X-Ns-Signature", "")
	if len(encoded) != base64.RawURLEncoding.EncodedLen(ed25519.SignatureSize) {
		return Device{}, ErrUnauthenticated
	}
	signature, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || len(signature) != ed25519.SignatureSize {
		return Device{}, ErrUnauthenticated
	}

	var der []byte
	err = db.QueryRowContext(ctx, `SELECT public_key FROM devices WHERE id = $1 AND retired_at IS NULL`, id).Scan(&der)
	if err != nil {
		return Device{}, lookupError(err)
	}
	if !validSignature(der, r.Method, r.RequestURI, stamp, body, signature) {
		return Device{}, ErrUnauthenticated
	}
	return acceptTimestamp(ctx, db, id, der, ms)
}

// Tekshiruv vaqtida qurilma chiqarilgan yoki kaliti almashtirilgan bo‘lishi mumkin.
func acceptTimestamp(ctx context.Context, db *sql.DB, id string, der []byte, ms int64) (Device, error) {
	var device Device
	err := db.QueryRowContext(ctx, `
		UPDATE devices SET last_signed_ts = $3
		WHERE id = $1 AND public_key = $2 AND retired_at IS NULL
		  AND (last_signed_ts IS NULL OR last_signed_ts < $3)
		RETURNING id, organization_id, site_id, key_fingerprint`, id, der, ms).
		Scan(&device.ID, &device.OrganizationID, &device.SiteID, &device.KeyFingerprint)
	if err != nil {
		return Device{}, lookupError(err)
	}
	return device, nil
}
