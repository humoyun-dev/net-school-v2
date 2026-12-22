package campus

// campus-verifier.ts va campus.service.ts `sync`: hub so‘rovi imzosi (ADR 0005 qurilma qoidasi hub kaliti bilan) va
// bitta tranzaksiyadagi sinxronlash.

import (
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"database/sql"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

const (
	// SignatureWindow device-verifier.ts `SIGNATURE_WINDOW_MS`.
	SignatureWindow = 30 * time.Second
	// MaxSyncBody sinxronlash tanasi chegarasi (faqat jonli hub ID’si va oynadagi vaqt bilan ochiladi).
	MaxSyncBody = 8 << 20
	// syncReadWindow 8 MiB server’ning 10 s o‘qish muddatiga sig‘masligi mumkin (sekin WAN).
	syncReadWindow = time.Minute
	maxDelivered   = 20
)

var stampPattern = regexp.MustCompile(`^[0-9]{1,16}$`)

// Authenticated imzosi tekshirilgan hub.
type Authenticated struct{ ID, OrganizationID string }

// one bitta qiymatli sarlavha (takrorlangani yaroqsiz).
func one(h http.Header, name string) string {
	if v := h.Values(name); len(v) == 1 {
		return v[0]
	}
	return ""
}

// claimed imzosiz da’vo: hub ID’si va oynadagi vaqt.
func (s *Central) claimed(r *http.Request) (hubID, stamp string, ts int64, ok bool) {
	hubID, stamp = one(r.Header, "X-Ns-Hub-Id"), one(r.Header, "X-Ns-Timestamp")
	if !httpx.IsUUID(hubID) || !stampPattern.MatchString(stamp) {
		return "", "", 0, false
	}
	ts, _ = strconv.ParseInt(stamp, 10, 64)
	age := s.now().UnixMilli() - ts
	window := SignatureWindow.Milliseconds()
	return hubID, stamp, ts, age <= window && age >= -window
}

func (s *Central) liveHub(ctx context.Context, hubID string) (hub Authenticated, der []byte, err error) {
	err = s.DB.QueryRowContext(ctx, `SELECT id, organization_id, public_key FROM campus_hubs WHERE id = $1 AND revoked_at IS NULL`, hubID).
		Scan(&hub.ID, &hub.OrganizationID, &der)
	return hub, der, err
}

// largeBody `mayCarryLargeBody`: boshqa har qanday so‘rov umumiy 64 KiB chegarada qoladi (413).
func (s *Central) largeBody(w http.ResponseWriter, r *http.Request) int64 {
	hubID, _, _, ok := s.claimed(r)
	if !ok {
		return httpx.BodyLimit
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if _, _, err := s.liveHub(ctx, hubID); err != nil {
		return httpx.BodyLimit
	}
	httpx.Stretch(w, syncReadWindow)
	return MaxSyncBody
}

// Verify noma’lum yoki bekor qilingan hub va har qanday imzo xatosi — bir xil unauthenticated. Hisoblagich faqat imzo
// to‘g‘ri bo‘lgandan keyin, shartli update bilan siljiydi: replay va parallel takror rad etiladi.
func (s *Central) Verify(ctx context.Context, r *http.Request, body []byte) (Authenticated, error) {
	var none Authenticated
	hubID, stamp, ts, ok := s.claimed(r)
	signature := deviceauth.DecodeBase64URL(one(r.Header, "X-Ns-Signature"))
	if !ok || len(signature) != ed25519.SignatureSize {
		return none, httpx.Unauthenticated
	}
	hub, der, err := s.liveHub(ctx, hubID)
	if err == sql.ErrNoRows {
		return none, httpx.Unauthenticated
	}
	if err != nil {
		return none, err
	}
	parsed, err := x509.ParsePKIXPublicKey(der)
	key, isKey := parsed.(ed25519.PublicKey)
	if err != nil || !isKey || !ed25519.Verify(key, deviceauth.SigningInput(r.Method, r.RequestURI, stamp, body), signature) {
		return none, httpx.Unauthenticated
	}
	res, err := s.DB.ExecContext(ctx, `UPDATE campus_hubs SET last_signed_ts = $2 WHERE id = $1 AND revoked_at IS NULL
		AND (last_signed_ts IS NULL OR last_signed_ts < $2)`, hub.ID, ts)
	if err != nil {
		return none, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return none, httpx.Unauthenticated
	}
	return hub, nil
}

// SyncResult contracts `campusSyncResultSchema`.
type SyncResult struct {
	AuditCursor *cursor     `json:"auditCursor"`
	Actions     []delivered `json:"actions"`
}

var siteConflict = conflict("Site belongs to another hub", "site_conflict")

// Sync bitta tranzaksiya: bino egaligi, snapshot, audit nusxasi, amal natijalari va yetkaziladigan amallar. Bino
// markazniki yoki boshqa hub’niki bo‘lsa — site_conflict va hech narsa yozilmaydi.
func (s *Central) Sync(ctx context.Context, hub Authenticated, in syncInput, corr string) (*SyncResult, error) {
	now := s.now()
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	exists := func(query string, args ...any) (bool, error) {
		var found bool
		err := tx.QueryRowContext(ctx, `SELECT EXISTS (`+query+`)`, args...).Scan(&found)
		return found, err
	}
	if len(in.siteIDs) > 0 {
		slices.Sort(in.siteIDs) // parallel sync’lar bir xil tartibda qulflaydi
		ids := pq.Array(in.siteIDs)
		if found, err := exists(`SELECT 1 FROM sites WHERE id = ANY($1::uuid[])`, ids); err != nil || found {
			return nil, orElse(err, siteConflict)
		}
		// Egalik faqat shu tashkilotning bekor qilingan hub’idan o‘tadi (qayta juftlangan kampus).
		if _, err := tx.ExecContext(ctx, `INSERT INTO campus_sites (site_id, hub_id, organization_id) SELECT unnest($1::uuid[]), $2, $3
			ON CONFLICT (site_id) DO UPDATE SET hub_id = excluded.hub_id WHERE campus_sites.organization_id = excluded.organization_id
			AND campus_sites.hub_id IN (SELECT id FROM campus_hubs WHERE revoked_at IS NOT NULL)`, ids, hub.ID, hub.OrganizationID); err != nil {
			return nil, err
		}
		if found, err := exists(`SELECT 1 FROM campus_sites WHERE site_id = ANY($1::uuid[]) AND hub_id <> $2`, ids, hub.ID); err != nil || found {
			return nil, orElse(err, siteConflict)
		}
	}
	snapshot, err := jsonord.Marshal(in.snapshot)
	if err != nil {
		return nil, err
	}
	// Imzo tekshirilgandan keyin bekor qilingan bo‘lsa ham hech narsa yozilmaydi.
	res, err := tx.ExecContext(ctx, `UPDATE campus_hubs SET snapshot = $2::jsonb, snapshot_at = $3, last_sync_at = $3 WHERE id = $1 AND revoked_at IS NULL`,
		hub.ID, string(snapshot), now)
	if err != nil {
		return nil, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return nil, orElse(err, httpx.Unauthenticated)
	}
	out := &SyncResult{}
	if len(in.audit) > 0 {
		events, err := jsonord.Marshal(in.audit)
		if err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO campus_audit_events (hub_id, id, organization_id, site_id, actor_user_id, action,
			target_type, target_id, result, correlation_id, details, "at", received_at)
			SELECT $1, x."id", $2, x."siteId", x."actorUserId", x."action", x."targetType", x."targetId", x."result", x."correlationId", x."details", x."at", $3
			FROM jsonb_to_recordset($4::jsonb) AS x("id" uuid, "siteId" uuid, "actorUserId" uuid, "action" text, "targetType" text,
			"targetId" text, "result" text, "correlationId" text, "details" jsonb, "at" timestamptz) ON CONFLICT DO NOTHING`,
			hub.ID, hub.OrganizationID, now, string(events)); err != nil {
			return nil, err
		}
		ids := make([]string, len(in.audit))
		for i, e := range in.audit {
			ids[i], _ = e.(*jsonord.Obj).Get("id").(string)
		}
		var last cursor
		err = tx.QueryRowContext(ctx, `SELECT `+utcMicros+`, id FROM campus_audit_events WHERE hub_id = $1 AND id = ANY($2::uuid[])
			ORDER BY "at" DESC, id DESC LIMIT 1`, hub.ID, pq.Array(ids)).Scan(&last.At, &last.ID)
		if err != nil && err != sql.ErrNoRows {
			return nil, err
		}
		if err == nil {
			out.AuditCursor = &last
		}
	}
	if err := s.applyResults(ctx, tx, hub, in.results, now, corr); err != nil {
		return nil, err
	}
	if out.Actions, err = deliver(ctx, tx, hub, now); err != nil {
		return nil, err
	}
	return out, tx.Commit()
}

func orElse(err, otherwise error) error {
	if err != nil {
		return err
	}
	return otherwise
}

// applyResults natija faqat shu hub’ning yetkazilgan (yoki javobsiz deb yopilgan) amaliga qo‘llanadi. running — oraliq
// summary, holat delivered, audit yo‘q.
func (s *Central) applyResults(ctx context.Context, tx *sql.Tx, hub Authenticated, results []actionResult, now time.Time, corr string) error {
	for _, r := range results {
		terminal := r.Status != "running"
		status, version := "delivered", 0
		if terminal {
			status = r.Status
		}
		if r.Version != nil {
			version = *r.Version
		}
		body := jsonord.NewObj()
		body.Set("code", r.Code)
		body.Set("summary", r.Summary)
		result, err := jsonord.Marshal(body)
		if err != nil {
			return err
		}
		var id string
		err = tx.QueryRowContext(ctx, `UPDATE campus_actions SET status = $3, result_version = $4, result = $5::jsonb, updated_at = $6
			WHERE id = $1 AND hub_id = $2 AND CASE WHEN $7::int IS NULL THEN result_version = 0 ELSE result_version < $7::int END
			AND (status = 'delivered' OR status = 'expired' AND result->>'code' = 'no_answer') RETURNING id`,
			r.ID, hub.ID, status, version, string(result), now, r.Version).Scan(&id)
		if err != nil && err != sql.ErrNoRows {
			return err
		}
		if err == sql.ErrNoRows {
			// Yopilgan rollout uchun faqat shu yakunning yangiroq sonlari qabul qilinadi.
			if r.Version != nil && (r.Status == "done" || r.Status == "failed" && r.Code != nil && *r.Code == "cancelled") {
				if _, err := tx.ExecContext(ctx, `UPDATE campus_actions SET result = $3::jsonb, result_version = $4, updated_at = $5
					WHERE id = $1 AND hub_id = $2 AND result_version < $4 AND kind = 'software' AND status = $6
					AND result->>'code' IS NOT DISTINCT FROM $7::text`, r.ID, hub.ID, string(result), version, now, r.Status, r.Code); err != nil {
					return err
				}
			}
			continue
		}
		if !terminal {
			continue
		}
		outcome := "failed"
		if r.Status == "done" {
			outcome = "succeeded"
		}
		if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &hub.OrganizationID, Action: "campus.action_result", TargetType: "campus_action",
			TargetID: id, Result: outcome, Details: map[string]any{"hubId": hub.ID, "status": r.Status, "code": r.Code}}, corr); err != nil {
			return err
		}
	}
	return nil
}

// deliver eskisidan boshlab ko‘pi bilan 20 ta: muddati o‘tmagan pending’lar va kampus hali hech narsa demagan delivered’lar.
// pending → delivered shartli: parallel bekor qilingan amal javobga tushmaydi.
func deliver(ctx context.Context, tx *sql.Tx, hub Authenticated, now time.Time) ([]delivered, error) {
	rows, err := tx.QueryContext(ctx, `SELECT a.id, a.kind, a.payload::text, a.requested_by, u.display_name, a.expires_at, a.status
		FROM campus_actions a JOIN users u ON u.id = a.requested_by
		WHERE a.hub_id = $1 AND (a.status = 'pending' AND a.expires_at > $2 OR a.status = 'delivered' AND a.result IS NULL)
		ORDER BY a.created_at, a.id LIMIT $3`, hub.ID, now, maxDelivered)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var open []delivered
	var pending []string
	for rows.Next() {
		var d delivered
		var payload, status string
		var expires time.Time
		if err := rows.Scan(&d.ID, &d.Kind, &payload, &d.RequestedBy.ID, &d.RequestedBy.Name, &expires, &status); err != nil {
			return nil, err
		}
		if d.Payload, err = jsonord.Parse([]byte(payload)); err != nil {
			return nil, err
		}
		d.ExpiresAt = iso(expires)
		open = append(open, d)
		if status == "pending" {
			pending = append(pending, d.ID)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	lost := map[string]bool{}
	for _, id := range pending {
		lost[id] = true
	}
	if len(pending) > 0 {
		taken, err := tx.QueryContext(ctx, `UPDATE campus_actions SET status = 'delivered', delivered_at = $2, updated_at = $2
			WHERE id = ANY($1::uuid[]) AND status = 'pending' RETURNING id`, pq.Array(pending), now)
		if err != nil {
			return nil, err
		}
		defer taken.Close()
		for taken.Next() {
			var id string
			if err := taken.Scan(&id); err != nil {
				return nil, err
			}
			delete(lost, id)
		}
		if err := taken.Err(); err != nil {
			return nil, err
		}
	}
	return slices.DeleteFunc(append([]delivered{}, open...), func(d delivered) bool { return lost[d.ID] }), nil
}
