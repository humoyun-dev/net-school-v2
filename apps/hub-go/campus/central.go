// Package campus markaziy server ↔ maktab hub’i (apps/api/src/modules/campus, P3c): juftlash, sinxronlash, markazdan amallar va
// paket yuklash. Markaz tomoni (Central) va kampus tomoni (School) bitta shartnoma (contract.go) ustida.
package campus

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"math"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
)

const (
	// Stale oxirgi sinxronlashdan shuncha vaqt o‘tsa kampus "eskirgan".
	Stale      = 180 * time.Second
	pairingTTL = 24 * time.Hour
	// utcMicros kursor `at`i mikrosekund aniqligida (millisekundga qisqartirilsa chegaradagi qator tushib qolardi).
	utcMicros = `to_char("at" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
)

// Central markaz tomoni. Now nil bo‘lsa soat vaqti; PackagesDir bo‘sh — paket ombori yo‘q.
type Central struct {
	DB          *sql.DB
	Now         func() time.Time
	Claims      *identity.Throttle
	PackagesDir string
}

// now JS `Date.now()` kabi millisekundgacha.
func (s *Central) now() time.Time { return clockNow(s.Now) }

func clockNow(now func() time.Time) time.Time {
	if now != nil {
		return now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func validation(message string) *httpx.APIError {
	return &httpx.APIError{Code: "validation_failed", Message: message}
}

func conflict(message, reason string) *httpx.APIError {
	return &httpx.APIError{Code: "conflict", Message: message, Reason: reason}
}

// require faqat butun tashkilot bo‘yicha ruxsat (markaz amallari bino darajasida berilmaydi).
func (s *Central) require(ctx context.Context, a *access.Actor, corr, action string, on audit.Target) error {
	if a == nil {
		return access.ErrUnauthenticated
	}
	return access.Require(ctx, s.DB, a, corr, action, access.Target{OrganizationID: a.OrganizationID}, on)
}

// admin Nest `#admin`: site.create faqat butun tashkilot IT adminida.
func (s *Central) admin(ctx context.Context, a *access.Actor, corr, target string) error {
	return s.require(ctx, a, corr, "site.create", audit.Target{TargetType: "campus_hub", TargetID: target})
}

type hubRef struct {
	id         string
	revoked    bool
	lastSyncAt sql.NullTime
}

// hub topilmagan yoki begona hub — ruxsatsizlik kabi (mavjudligi oshkor bo‘lmaydi).
func (s *Central) hub(ctx context.Context, a *access.Actor, corr, action, hubID string) (hubRef, error) {
	var h hubRef
	err := sql.ErrNoRows
	if httpx.IsUUID(hubID) {
		err = s.DB.QueryRowContext(ctx, `SELECT id, revoked_at IS NOT NULL, last_sync_at FROM campus_hubs WHERE id = $1 AND organization_id = $2`,
			hubID, a.OrganizationID).Scan(&h.id, &h.revoked, &h.lastSyncAt)
	}
	if err == sql.ErrNoRows {
		return h, access.Deny(ctx, s.DB, a, corr, action, audit.Target{TargetType: "campus_hub", TargetID: hubID}, nil)
	}
	return h, err
}

// Pairing contracts `campusPairingSchema`: token faqat shu javobda.
type Pairing struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	Token     string     `json:"token"`
	ExpiresAt httpx.Time `json:"expiresAt"`
}

func hashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

// CreatePairing POST /campus-hubs/pairings.
func (s *Central) CreatePairing(ctx context.Context, a *access.Actor, corr, name string) (*Pairing, error) {
	if err := s.admin(ctx, a, corr, name); err != nil {
		return nil, err
	}
	raw := make([]byte, 32)
	rand.Read(raw)
	token := "nsc_" + base64.RawURLEncoding.EncodeToString(raw)
	now := s.now()
	expires := now.Add(pairingTTL)
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	out := &Pairing{Name: name, Token: token, ExpiresAt: httpx.Time(expires)}
	if err := tx.QueryRowContext(ctx, `INSERT INTO campus_pairings (organization_id, name, token_hash, created_by, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, a.OrganizationID, name, hashToken(token), a.UserID, now, expires).Scan(&out.ID); err != nil {
		return nil, err
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &a.OrganizationID, ActorUserID: &a.UserID, Action: "campus.pairing_created",
		TargetType: "campus_pairing", TargetID: out.ID, Result: "succeeded",
		Details: map[string]any{"name": name, "expiresAt": iso(expires)}}, corr); err != nil {
		return nil, err
	}
	return out, tx.Commit()
}

// Claimed contracts `campusClaimResultSchema`.
type Claimed struct {
	HubID            string `json:"hubId"`
	OrganizationName string `json:"organizationName"`
}

// Claim POST /campus/claim: token bir martalik; shartli update parallel claim’dan bittasini o‘tkazadi.
func (s *Central) Claim(ctx context.Context, token, publicKey, clientIP, corr string) (*Claimed, error) {
	if !s.Claims.Hit(clientIP) {
		return nil, httpx.RateLimited
	}
	// Kalit tokenni sarflashdan oldin tekshiriladi.
	_, der := deviceauth.ParsePublicKey(publicKey)
	if der == nil {
		return nil, httpx.Validation
	}
	now := s.now()
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var pairingID, org, name, createdBy string
	err = tx.QueryRowContext(ctx, `UPDATE campus_pairings SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
		RETURNING id, organization_id, name, created_by`, hashToken(token), now).Scan(&pairingID, &org, &name, &createdBy)
	if err == sql.ErrNoRows {
		return nil, httpx.Unauthenticated
	}
	if err != nil {
		return nil, err
	}
	out := &Claimed{}
	if err := tx.QueryRowContext(ctx, `INSERT INTO campus_hubs (organization_id, name, public_key, created_by, claimed_at)
		VALUES ($1, $2, $3, $4, $5) RETURNING id`, org, name, der, createdBy, now).Scan(&out.HubID); err != nil {
		if pgerr.IsUnique(err) { // tranzaksiya qaytadi: token sarflanmaydi
			return nil, conflict("Hub key is already paired", "")
		}
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE campus_pairings SET hub_id = $2 WHERE id = $1`, pairingID, out.HubID); err != nil {
		return nil, err
	}
	if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, Action: "campus.claimed", TargetType: "campus_hub", TargetID: out.HubID,
		Result: "succeeded", Details: map[string]any{"pairingId": pairingID, "name": name}}, corr); err != nil {
		return nil, err
	}
	if err := tx.QueryRowContext(ctx, `SELECT name FROM organizations WHERE id = $1`, org).Scan(&out.OrganizationName); err != nil {
		return nil, err
	}
	return out, tx.Commit()
}

// Hub contracts `campusHubSchema`.
type Hub struct {
	ID           string      `json:"id"`
	Name         string      `json:"name"`
	ClaimedAt    httpx.Time  `json:"claimedAt"`
	RevokedAt    *httpx.Time `json:"revokedAt"`
	LastSyncAt   *httpx.Time `json:"lastSyncAt"`
	Stale        bool        `json:"stale"`
	Devices      HubDevices  `json:"devices"`
	PolicyFailed float64     `json:"policyFailed"`
}

// HubDevices snapshot’dagi qurilmalar.
type HubDevices struct {
	Total  int `json:"total"`
	Online int `json:"online"`
}

// Sonlar SQL’da hisoblanadi: ko‘p MB’li snapshot ro‘yxat uchun o‘qilmaydi. policyFailed float8 (Nest’dagi kabi double):
// bitta hub yuborgan sonlar yig‘indisi bigint’dan oshib butun panelni yiqitmaydi.
const hubColumns = `id, name, claimed_at, revoked_at, last_sync_at,
	jsonb_array_length(coalesce(snapshot->'devices', '[]'::jsonb)),
	(SELECT count(*) FROM jsonb_array_elements(coalesce(snapshot->'devices', '[]'::jsonb)) d WHERE d->'online' = 'true'::jsonb),
	(SELECT coalesce(sum((d->'policy'->>'failed')::float8), 0) FROM jsonb_array_elements(coalesce(snapshot->'devices', '[]'::jsonb)) d)`

type scanner interface{ Scan(dst ...any) error }

func timePtr(t sql.NullTime) *httpx.Time {
	if !t.Valid {
		return nil
	}
	v := httpx.Time(t.Time)
	return &v
}

func (s *Central) scanHub(row scanner, extra ...any) (*Hub, error) {
	var h Hub
	var claimed time.Time
	var revoked, synced sql.NullTime
	if err := row.Scan(append([]any{&h.ID, &h.Name, &claimed, &revoked, &synced, &h.Devices.Total, &h.Devices.Online, &h.PolicyFailed}, extra...)...); err != nil {
		return nil, err
	}
	h.ClaimedAt, h.RevokedAt, h.LastSyncAt = httpx.Time(claimed), timePtr(revoked), timePtr(synced)
	h.Stale = !synced.Valid || s.now().Sub(synced.Time) > Stale
	return &h, nil
}

// List GET /campus-hubs.
func (s *Central) List(ctx context.Context, a *access.Actor, corr string) ([]*Hub, error) {
	if err := s.admin(ctx, a, corr, "list"); err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT `+hubColumns+` FROM campus_hubs WHERE organization_id = $1 ORDER BY name, id`, a.OrganizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Hub{}
	for rows.Next() {
		h, err := s.scanHub(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *Central) view(ctx context.Context, id string) (*Hub, error) {
	return s.scanHub(s.DB.QueryRowContext(ctx, `SELECT `+hubColumns+` FROM campus_hubs WHERE id = $1`, id))
}

// Revoke POST /campus-hubs/:id/revoke: idempotent, audit bir marta.
func (s *Central) Revoke(ctx context.Context, a *access.Actor, corr, hubID string) (*Hub, error) {
	if err := s.admin(ctx, a, corr, hubID); err != nil {
		return nil, err
	}
	h, err := s.hub(ctx, a, corr, "site.create", hubID)
	if err != nil {
		return nil, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var name, org string
	err = tx.QueryRowContext(ctx, `UPDATE campus_hubs SET revoked_at = $2, revoked_by = $3 WHERE id = $1 AND revoked_at IS NULL
		RETURNING name, organization_id`, h.id, s.now(), a.UserID).Scan(&name, &org)
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	if err == nil {
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, ActorUserID: &a.UserID, Action: "campus.revoked",
			TargetType: "campus_hub", TargetID: h.id, Result: "succeeded", Details: map[string]any{"name": name}}, corr); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.view(ctx, h.id)
}

// HubDetail contracts `campusHubDetailSchema`.
type HubDetail struct {
	Hub
	Snapshot   any         `json:"snapshot"`
	SnapshotAt *httpx.Time `json:"snapshotAt"`
}

// stored bazadagi jsonb matni Nest (JSON.parse) tartibida; NULL — nil.
func stored(text sql.NullString) (any, error) {
	if !text.Valid {
		return nil, nil
	}
	return jsonord.Parse([]byte(text.String))
}

// Detail GET /campus-hubs/:id.
func (s *Central) Detail(ctx context.Context, a *access.Actor, corr, hubID string) (*HubDetail, error) {
	if err := s.admin(ctx, a, corr, hubID); err != nil {
		return nil, err
	}
	h, err := s.hub(ctx, a, corr, "site.create", hubID)
	if err != nil {
		return nil, err
	}
	var snapshot sql.NullString
	var at sql.NullTime
	view, err := s.scanHub(s.DB.QueryRowContext(ctx, `SELECT `+hubColumns+`, snapshot::text, snapshot_at FROM campus_hubs WHERE id = $1`, h.id), &snapshot, &at)
	if err != nil {
		return nil, err
	}
	out := &HubDetail{Hub: *view, SnapshotAt: timePtr(at)}
	out.Snapshot, err = stored(snapshot)
	return out, err
}

// AuditEvent contracts `campusAuditEventSchema` (markaz nusxasi).
type AuditEvent struct {
	ID            string  `json:"id"`
	SiteID        *string `json:"siteId"`
	ActorUserID   *string `json:"actorUserId"`
	Action        string  `json:"action"`
	TargetType    *string `json:"targetType"`
	TargetID      *string `json:"targetId"`
	Result        string  `json:"result"`
	CorrelationID string  `json:"correlationId"`
	Details       any     `json:"details"`
	At            string  `json:"at"`
}

// AuditPage contracts `campusAuditPageSchema`.
type AuditPage struct {
	Events []AuditEvent `json:"events"`
	Next   *cursor      `json:"next"`
}

type auditQuery struct {
	before *cursor
	limit  int
}

// queryLimit `z.coerce.number().int().min(1).max(max).default(50)`; strict — boshqa kalit keys’dan tashqari rad etiladi.
func queryLimit(q url.Values, max float64, keys ...string) (int, bool) {
	for key := range q {
		if key != "limit" && !strings.Contains(" "+strings.Join(keys, " ")+" ", " "+key+" ") {
			return 0, false
		}
	}
	values, present := q["limit"]
	if !present {
		return 50, true
	}
	n, ok := httpx.JSNumber(values[0])
	return int(n), len(values) == 1 && ok && n == math.Trunc(n) && n >= 1 && n <= max
}

// parseAuditQuery `campusAuditQuerySchema`: `before=<at>,<id>`.
func parseAuditQuery(raw string) (auditQuery, bool) {
	q := httpx.ParseQuery(raw)
	var out auditQuery
	var ok bool
	if out.limit, ok = queryLimit(q, 200, "before"); !ok {
		return out, false
	}
	values, present := q["before"]
	if !present {
		return out, true
	}
	if len(values) != 1 || utf8.RuneCountInString(values[0]) > 200 {
		return out, false
	}
	parts := strings.Split(values[0], ",")
	if len(parts) != 2 || !isTime(parts[0]) || !isUUID(parts[1]) {
		return out, false
	}
	out.before = &cursor{At: parts[0], ID: parts[1]}
	return out, true
}

// Audit GET /campus-hubs/:id/audit: yangidan eskiga, (at, id) kursori bilan.
func (s *Central) Audit(ctx context.Context, a *access.Actor, corr, hubID string, q auditQuery) (*AuditPage, error) {
	if err := s.admin(ctx, a, corr, hubID); err != nil {
		return nil, err
	}
	h, err := s.hub(ctx, a, corr, "site.create", hubID)
	if err != nil {
		return nil, err
	}
	var before, beforeID any
	if q.before != nil {
		before, beforeID = q.before.At, q.before.ID
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id, site_id, actor_user_id, action, target_type, target_id, result, correlation_id, details::text, `+utcMicros+`
		FROM campus_audit_events WHERE hub_id = $1 AND ($2::timestamptz IS NULL OR (at, id) < ($2::timestamptz, $3::uuid))
		ORDER BY at DESC, id DESC LIMIT $4`, h.id, before, beforeID, q.limit+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &AuditPage{Events: []AuditEvent{}}
	for rows.Next() {
		var e AuditEvent
		var details string
		if err := rows.Scan(&e.ID, &e.SiteID, &e.ActorUserID, &e.Action, &e.TargetType, &e.TargetID, &e.Result, &e.CorrelationID, &details, &e.At); err != nil {
			return nil, err
		}
		if e.Details, err = jsonord.Parse([]byte(details)); err != nil {
			return nil, err
		}
		out.Events = append(out.Events, e)
	}
	if len(out.Events) > q.limit {
		out.Events = out.Events[:q.limit]
		last := out.Events[q.limit-1]
		out.Next = &cursor{At: last.At, ID: last.ID}
	}
	return out, rows.Err()
}
