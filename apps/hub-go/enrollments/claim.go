package enrollments

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
	"github.com/lib/pq"
)

// ClaimInput `claimRequestSchema` (tekshirilgan). Report — zod chiqishi (bazaga shu ko‘rinishda yoziladi).
type ClaimInput struct {
	Token, PublicKey, Proof, Hostname string
	Report                            *jsonord.Obj
	HelperPublicKey, HelperProof      *string
	// Platform va MachineID birga keladi: ChromeOS yoki Windows xona tokeni; bir martalik claim’da ikkalasi nil.
	Platform, MachineID *string
}

// Claimed contracts `claimResponseSchema`.
type Claimed struct {
	DeviceID                 string `json:"deviceId"`
	SiteID                   string `json:"siteId"`
	HeartbeatIntervalSeconds int    `json:"heartbeatIntervalSeconds"`
}

// validProof `verifyClaimProof`: kalit egaligi isbotlanadi va token bilan bog‘lanadi.
func validProof(key ed25519.PublicKey, token, publicKey, proof string) bool {
	return ed25519.Verify(key, []byte("NSCLAIM1\n"+token+"\n"+publicKey), deviceauth.DecodeBase64URL(proof))
}

func fingerprint(der []byte) string { return fmt.Sprintf("%x", sha256.Sum256(der)) }

func conflict(message, reason string) *httpx.APIError {
	return &httpx.APIError{Code: "conflict", Message: message, Reason: reason}
}

// Claim qurilma tomoni: token bir martalik (yoki ko‘p martalik xona/ChromeOS tokeni), kalit egaligi proof bilan isbotlanadi.
func (s *Service) Claim(ctx context.Context, in ClaimInput, clientIP, corr string) (*Claimed, error) {
	if !s.Throttle.Hit(clientIP) {
		return nil, httpx.RateLimited
	}
	tokenHash := hashToken(in.Token)
	key, der := deviceauth.ParsePublicKey(in.PublicKey)
	// Proof tokenni sarflashdan oldin tekshiriladi: noto‘g‘ri proof tokenni yoqmaydi.
	if key == nil || !validProof(key, in.Token, in.PublicKey, in.Proof) {
		return nil, s.claimFailed(ctx, tokenHash, "invalid_proof", corr, in.Platform)
	}
	var helperKey *string
	if in.HelperPublicKey != nil && in.HelperProof != nil {
		parsed, helperDer := deviceauth.ParsePublicKey(*in.HelperPublicKey)
		// Companion kaliti bilan bir xil kalit ikki imzolovchini ajratib bo‘lmas qilardi.
		if parsed == nil || bytes.Equal(helperDer, der) {
			return nil, s.claimFailed(ctx, tokenHash, "invalid_helper_key", corr, in.Platform)
		}
		if !validProof(parsed, in.Token, *in.HelperPublicKey, *in.HelperProof) {
			return nil, s.claimFailed(ctx, tokenHash, "invalid_helper_proof", corr, in.Platform)
		}
		// Kanonik ko‘rinishda saqlanadi: unique cheklov bir kalitning turli yozuvlarini ham ushlaydi.
		canonical := base64.RawURLEncoding.EncodeToString(helperDer)
		helperKey = &canonical
	}
	now := s.now()
	claimed, err := inTx(ctx, s.DB, func(tx *sql.Tx) (*Claimed, error) {
		switch {
		case in.Platform != nil && *in.Platform == "chromeos":
			return s.claimChromeos(ctx, tx, in, tokenHash, der, now, corr)
		case in.Platform != nil:
			return s.claimWindowsRoom(ctx, tx, in, tokenHash, der, helperKey, now, corr)
		}
		var enrollment struct{ id, org, site string }
		var room *string
		err := tx.QueryRowContext(ctx, `UPDATE enrollments SET claimed_at = $2
			WHERE token_hash = $1 AND claimed_at IS NULL AND revoked_at IS NULL AND expires_at > $2
			RETURNING id, organization_id, site_id, room_id`, tokenHash, now).Scan(&enrollment.id, &enrollment.org, &enrollment.site, &room)
		if err == sql.ErrNoRows {
			// Javobi yo‘qolgan claim’ning aynan takrori (o‘sha qurilma va helper kaliti): o‘sha qurilma qaytadi, hech narsa yozilmaydi.
			// Yuqoridagi UPDATE’dan keyin: parallel ketayotgan birinchi claim qator qulfida kutiladi, so‘ng uning qurilmasi ko‘rinadi.
			same := Claimed{HeartbeatIntervalSeconds: heartbeatIntervalSeconds}
			err := tx.QueryRowContext(ctx, `SELECT d.id, d.site_id FROM enrollments e JOIN devices d ON d.id = e.device_id
				WHERE e.token_hash = $1 AND e.revoked_at IS NULL AND e.expires_at > $2 AND d.retired_at IS NULL
				  AND d.public_key = $3 AND d.helper_public_key IS NOT DISTINCT FROM $4`, tokenHash, now, der, helperKey).Scan(&same.DeviceID, &same.SiteID)
			if err == sql.ErrNoRows {
				return nil, nil
			}
			return &same, err
		}
		if err != nil {
			return nil, err
		}
		deviceID, err := insertDevice(ctx, tx, enrollment.org, enrollment.site, room, in, der, helperKey, now, nil, nil)
		if err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE enrollments SET device_id = $2 WHERE id = $1`, enrollment.id, deviceID); err != nil {
			return nil, err
		}
		return &Claimed{deviceID, enrollment.site, heartbeatIntervalSeconds}, audit.Write(ctx, tx, audit.Entry{OrganizationID: &enrollment.org,
			SiteID: &enrollment.site, Action: "device.claim", TargetType: "device", TargetID: deviceID, Result: "succeeded",
			Details: map[string]any{"enrollmentId": enrollment.id, "hostname": in.Hostname}}, corr)
	})
	if err == nil {
		if claimed == nil {
			return nil, s.claimFailed(ctx, tokenHash, "invalid_token", corr, in.Platform)
		}
		return claimed, nil
	}
	// Kalit allaqachon boshqa qurilmada: tranzaksiya qaytdi, token sarflanmadi.
	var refusal *httpx.APIError
	var api *httpx.APIError
	switch {
	case pgerr.IsUnique(err):
		// Parallel claim’lar (boshqa token) shu machineId’ni oldin yozdi.
		var pqErr *pq.Error
		if errors.As(err, &pqErr) && pqErr.Constraint == "devices_site_machine_active" {
			refusal = conflict("Device is already enrolled", "already_enrolled")
		} else {
			refusal = conflict("Device key is already enrolled", "")
		}
	case errors.As(err, &api) && (api.Reason == "already_enrolled" || api.Reason == "token_device_limit"):
		refusal = api
	}
	if refusal == nil {
		return nil, err
	}
	// Rad etilgan xona tokeni claim’i audit’ga yoziladi (tranzaksiyadan tashqarida: qaytarilmaydi).
	if in.Platform != nil && *in.Platform == "windows" {
		reason := refusal.Reason
		if reason == "" {
			reason = "key_already_enrolled"
		}
		// Token id’si targetId’da: audit `token` so‘zi bor detail kalitlarini tashlab yuboradi.
		if err := s.auditClaimFailure(ctx, tokenHash, in.Platform, corr, map[string]any{"via": "room_token", "reason": reason}); err != nil {
			// Audit yozilmasa ham mijoz asl 409 rad javobini oladi.
			log.Printf("[%s] device.claim audit write failed (%s)", corr, reason)
		}
	}
	return nil, refusal
}

// insertDevice `#insertWindowsDevice`: qurilma + capability hisoboti (+ xona tokeni maydonlari).
func insertDevice(ctx context.Context, tx *sql.Tx, org, site string, room *string, in ClaimInput, der []byte, helperKey *string,
	now time.Time, machineID, tokenID *string) (string, error) {
	report, err := jsonord.Marshal(in.Report)
	if err != nil {
		return "", err
	}
	var id string
	if err := tx.QueryRowContext(ctx, `INSERT INTO devices (organization_id, site_id, room_id, hostname, public_key, key_fingerprint,
			helper_public_key, enrolled_at, machine_id, chromeos_token_id)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
		org, site, room, in.Hostname, der, fingerprint(der), helperKey, now, machineID, tokenID).Scan(&id); err != nil {
		return "", err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO device_capabilities (device_id, organization_id, report, reported_at) VALUES ($1, $2, $3::jsonb, $4)`,
		id, org, string(report), now)
	return id, err
}

type roomToken struct {
	id, org, site string
	room          *string
	maxDevices    sql.NullInt64
}

// lockToken ko‘p martalik token qatori qulfi: parallel claim’lar `max_devices` dan oshib ketmasin.
func lockToken(ctx context.Context, tx *sql.Tx, tokenHash []byte, platform string, now time.Time) (*roomToken, error) {
	var t roomToken
	err := tx.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, max_devices FROM chromeos_enrollment_tokens
		WHERE token_hash = $1 AND platform = $2 AND revoked_at IS NULL AND expires_at > $3 FOR UPDATE`, tokenHash, platform, now).
		Scan(&t.id, &t.org, &t.site, &t.room, &t.maxDevices)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return &t, err
}

// underLimit tokenning faol qurilmalari max_devices dan kammi.
func underLimit(ctx context.Context, tx *sql.Tx, t *roomToken) error {
	if !t.maxDevices.Valid {
		return nil
	}
	var n int64
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM devices WHERE chromeos_token_id = $1 AND retired_at IS NULL`, t.id).Scan(&n); err != nil {
		return err
	}
	if n >= t.maxDevices.Int64 {
		return conflict("Token device limit reached", "token_device_limit")
	}
	return nil
}

// claimWindowsRoom Windows xona tokeni: ko‘p martalik. ChromeOS’dan farqli, mavjud qurilma hech qachon qayta kalitlanmaydi
// (MachineGuid soxtalashtirilishi mumkin, qayta kalitlash qurilmani tortib olishga yo‘l ochardi).
func (s *Service) claimWindowsRoom(ctx context.Context, tx *sql.Tx, in ClaimInput, tokenHash, der []byte, helperKey *string,
	now time.Time, corr string) (*Claimed, error) {
	t, err := lockToken(ctx, tx, tokenHash, "windows", now)
	if t == nil || err != nil {
		return nil, err
	}
	var existing string
	var replay bool
	err = tx.QueryRowContext(ctx, `SELECT id, chromeos_token_id IS NOT DISTINCT FROM $3 AND public_key = $4 AND helper_public_key IS NOT DISTINCT FROM $5
		FROM devices WHERE site_id = $1 AND machine_id = $2 AND retired_at IS NULL`, t.site, *in.MachineID, t.id, der, helperKey).Scan(&existing, &replay)
	if err == nil && replay {
		// Javobi yo‘qolgan claim’ning aynan takrori (token, qurilma va helper kaliti o‘sha): yangi qurilma ham, audit ham yo‘q.
		return &Claimed{existing, t.site, heartbeatIntervalSeconds}, nil
	}
	if err == nil {
		return nil, conflict("Device is already enrolled", "already_enrolled")
	}
	if err != sql.ErrNoRows {
		return nil, err
	}
	if err := underLimit(ctx, tx, t); err != nil {
		return nil, err
	}
	deviceID, err := insertDevice(ctx, tx, t.org, t.site, t.room, in, der, helperKey, now, in.MachineID, &t.id)
	if err != nil {
		return nil, err
	}
	return &Claimed{deviceID, t.site, heartbeatIntervalSeconds}, audit.Write(ctx, tx, audit.Entry{OrganizationID: &t.org, SiteID: &t.site,
		Action: "device.claim", TargetType: "device", TargetID: deviceID, Result: "succeeded",
		Details: map[string]any{"enrollmentRef": t.id, "hostname": in.Hostname, "via": "room_token"}}, corr)
}

// claimChromeos ChromeOS: token ko‘p martalik. Shu site’da shu machineId’li faol qurilma bo‘lsa kaliti almashtiriladi va
// monoton hisoblagich nolga qaytadi (eski kalit imzosi endi 401).
func (s *Service) claimChromeos(ctx context.Context, tx *sql.Tx, in ClaimInput, tokenHash, der []byte, now time.Time, corr string) (*Claimed, error) {
	t, err := lockToken(ctx, tx, tokenHash, "chromeos", now)
	if t == nil || err != nil {
		return nil, err
	}
	keyPrint := fingerprint(der)
	// Hisobdan chiqarilgan qurilmaning kaliti (o‘sha profil) qaytib kirmaydi (ADR 0026).
	var retired bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM devices WHERE key_fingerprint = $1 AND retired_at IS NOT NULL)`, keyPrint).Scan(&retired); err != nil {
		return nil, err
	}
	if retired {
		return nil, conflict("Device is retired", "device_retired")
	}
	var existing struct {
		id, fingerprint string
		heartbeat       sql.NullTime
		tokenPlatform   sql.NullString
	}
	err = tx.QueryRowContext(ctx, `SELECT d.id, d.key_fingerprint, d.last_heartbeat_at, t.platform FROM devices d
		LEFT JOIN chromeos_enrollment_tokens t ON t.id = d.chromeos_token_id
		WHERE d.site_id = $1 AND d.machine_id = $2 AND d.retired_at IS NULL`, t.site, *in.MachineID).
		Scan(&existing.id, &existing.fingerprint, &existing.heartbeat, &existing.tokenPlatform)
	found := err == nil
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	// Windows MachineGuid sir emas: ChromeOS tokeni egasi uni yuborib Windows qurilma kalitini almashtira olmasin.
	if found && existing.tokenPlatform.String != "chromeos" {
		return nil, conflict("Device is already enrolled", "already_enrolled")
	}
	var deviceID, org, site string
	if found {
		// Onlayn qurilmaning kalitini boshqa birov tortib ololmaydi; o‘sha kalitning qayta claim’i — tortib olish emas.
		if existing.fingerprint != keyPrint && existing.heartbeat.Valid && now.UnixMilli()-existing.heartbeat.Time.UnixMilli() < 30_000 {
			return nil, conflict("Device is online", "device_active")
		}
		err = tx.QueryRowContext(ctx, `UPDATE devices SET public_key = $2, key_fingerprint = $3, hostname = $4, last_signed_ts = NULL
			WHERE id = $1 RETURNING id, organization_id, site_id`, existing.id, der, keyPrint, in.Hostname).Scan(&deviceID, &org, &site)
	} else {
		if err := underLimit(ctx, tx, t); err != nil {
			return nil, err
		}
		err = tx.QueryRowContext(ctx, `INSERT INTO devices (organization_id, site_id, room_id, hostname, public_key, key_fingerprint,
				machine_id, chromeos_token_id, enrolled_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, organization_id, site_id`,
			t.org, t.site, t.room, in.Hostname, der, keyPrint, *in.MachineID, t.id, now).Scan(&deviceID, &org, &site)
	}
	if err != nil {
		return nil, err
	}
	report, err := jsonord.Marshal(in.Report)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO device_capabilities (device_id, organization_id, report, reported_at) VALUES ($1, $2, $3::jsonb, $4)
		ON CONFLICT (device_id) DO UPDATE SET report = EXCLUDED.report, reported_at = EXCLUDED.reported_at`, deviceID, org, string(report), now); err != nil {
		return nil, err
	}
	action := "device.claim"
	if found {
		action = "device.rekeyed"
	}
	return &Claimed{deviceID, site, heartbeatIntervalSeconds}, audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site,
		Action: action, TargetType: "device", TargetID: deviceID, Result: "succeeded",
		Details: map[string]any{"enrollmentRef": t.id, "hostname": in.Hostname}}, corr)
}

// claimFailed Companion xatosi — 401; helper kaliti yoki proof’i noto‘g‘ri bo‘lsa — 400 (token sarflanmaydi).
func (s *Service) claimFailed(ctx context.Context, tokenHash []byte, reason, corr string, platform *string) error {
	if err := s.auditClaimFailure(ctx, tokenHash, platform, corr, map[string]any{"reason": reason}); err != nil {
		return err
	}
	if reason == "invalid_helper_key" || reason == "invalid_helper_proof" {
		return httpx.Validation
	}
	return httpx.Unauthenticated
}

// auditClaimFailure `device.claim` failed qatori; token ma’lum bo‘lsa org/site/target shu tokendan (token qiymati yozilmaydi).
func (s *Service) auditClaimFailure(ctx context.Context, tokenHash []byte, platform *string, corr string, details map[string]any) error {
	table := "enrollments"
	if platform != nil {
		table = "chromeos_enrollment_tokens"
	}
	var org, site, id *string
	err := s.DB.QueryRowContext(ctx, `SELECT organization_id, site_id, id FROM `+table+` WHERE token_hash = $1`, tokenHash).Scan(&org, &site, &id)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	entry := audit.Entry{OrganizationID: org, SiteID: site, Action: "device.claim", Result: "failed", Details: details}
	if id != nil {
		entry.TargetType, entry.TargetID = "enrollment", *id
	}
	return audit.Write(ctx, s.DB, entry, corr)
}
