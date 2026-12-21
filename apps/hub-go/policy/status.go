package policy

import (
	"context"
	"database/sql"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

// ReceiptView contracts `receiptViewSchema`.
type ReceiptView struct {
	Applied    any        `json:"applied"`
	Status     string     `json:"status"`
	Rules      any        `json:"rules"`
	ReportedAt httpx.Time `json:"reportedAt"`
}

// LayerStatus panel uchun bir qatlam holati.
type BaselineStatus struct {
	Desired   Revision     `json:"desired"`
	Companion *ReceiptView `json:"companion"`
	Helper    *ReceiptView `json:"helper"`
	Status    string       `json:"status"`
}

type LessonStatus struct {
	Desired   LessonRevision `json:"desired"`
	Companion *ReceiptView   `json:"companion"`
	Helper    *ReceiptView   `json:"helper"`
	Status    string         `json:"status"`
}

// DeviceStatus contracts `policyStatusSchema` qurilma satri.
type DeviceStatus struct {
	DeviceID       string         `json:"deviceId"`
	Baseline       BaselineStatus `json:"baseline"`
	Lesson         *LessonStatus  `json:"lesson"`
	SuspendedUntil *httpx.Time    `json:"suspendedUntil"`
}

type receiptRow struct {
	layer, reporter, hash string
	applied, rules        *jsonord.Obj
	reportedAt            time.Time
}

// Status GET /policies/status: xona yoki site qurilmalari bo‘yicha desired/applied (spec §8: "30 tadan 29" umumlashtirilmaydi).
// roomID bo‘sh bo‘lmasa siteID e’tiborga olinmaydi.
func (s *Service) Status(ctx context.Context, a *access.Actor, corr string, roomID, siteID *string) ([]DeviceStatus, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	site, room, err := s.statusTarget(ctx, a, corr, roomID, siteID)
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id FROM devices WHERE organization_id = $1 AND site_id = $2 AND ($3::uuid IS NULL OR room_id = $3) AND retired_at IS NULL`,
		a.OrganizationID, site, room)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := []DeviceStatus{}
	if len(ids) == 0 {
		return out, nil
	}
	baseline, err := effectiveBaseline(ctx, s.DB, a.OrganizationID, site)
	if err != nil {
		return nil, err
	}
	receipts, err := s.receiptsOf(ctx, ids)
	if err != nil {
		return nil, err
	}
	lessonsOf, err := s.activeLessonsOf(ctx, ids)
	if err != nil {
		return nil, err
	}
	now := s.now()
	suspended, err := suspensionsOf(ctx, s.DB, ids, now)
	if err != nil {
		return nil, err
	}
	noHelper, err := s.helperless(ctx, ids)
	if err != nil {
		return nil, err
	}
	layers := map[string]*Version{}
	for _, lessonID := range lessonsOf {
		if _, done := layers[lessonID]; done {
			continue
		}
		id := lessonID
		if layers[lessonID], err = current(ctx, s.DB, scope{a.OrganizationID, &site, &id, "lesson"}); err != nil {
			return nil, err
		}
	}
	baselineDoc := layerDoc{baseline: baseline.Document}
	for _, id := range ids {
		pick := func(layer, reporter string) *receiptRow {
			for _, r := range receipts[id] {
				if r.layer == layer && r.reporter == reporter {
					return r
				}
			}
			return nil
		}
		none := noHelper[id]
		companion, helper := pick("baseline", "companion"), pick("baseline", "helper")
		d := DeviceStatus{DeviceID: id}
		d.Baseline = BaselineStatus{
			Desired:   baseline.Revision,
			Companion: receiptView(companion, baselineDoc, "baseline", "companion", none),
			Helper:    receiptView(helper, baselineDoc, "baseline", "helper", none),
			Status: worst(
				layerStatus(baselineDoc, "baseline", "companion", baseline.Hash, companion, nil, none, now),
				layerStatus(baselineDoc, "baseline", "helper", baseline.Hash, helper, nil, none, now)),
		}
		if lessonID := lessonsOf[id]; lessonID != "" && layers[lessonID] != nil {
			layer := layers[lessonID]
			doc := layerDoc{lessonMode: lessonMode(layer.Document)}
			lessonCompanion, lessonHelper := pick("lesson", "companion"), pick("lesson", "helper")
			// Bir xil allowlist’li yangi dars eski darsning receipt’ini meros qilmaydi.
			same := func(applied *jsonord.Obj) bool {
				if applied == nil {
					return false
				}
				version, ok := number(applied, "version")
				id, _ := applied.Get("lessonId").(string)
				return id == lessonID && ok && int(version) == layer.Version
			}
			d.Lesson = &LessonStatus{
				Desired:   LessonRevision{LessonID: lessonID, Version: layer.Version},
				Companion: receiptView(lessonCompanion, doc, "lesson", "companion", none),
				Helper:    receiptView(lessonHelper, doc, "lesson", "helper", none),
				Status: worst(
					layerStatus(doc, "lesson", "companion", layer.ContentHash, lessonCompanion, same, none, now),
					layerStatus(doc, "lesson", "helper", layer.ContentHash, lessonHelper, same, none, now)),
			}
		}
		if lease := suspended[id]; lease != nil {
			t := httpx.Time(lease.EndsAt)
			d.SuspendedUntil = &t
		}
		out = append(out, d)
	}
	return out, nil
}

func lessonMode(document any) string {
	doc, _ := document.(*jsonord.Obj)
	mode, _ := path(doc, "web", "mode").(string)
	return mode
}

// layerStatus policy-delivery.service.ts `#layerStatus`. matches nil — qo‘shimcha shart yo‘q (bazaviy qatlam).
func layerStatus(doc layerDoc, layer, reporter, desiredHash string, receipt *receiptRow, matches func(*jsonord.Obj) bool, noHelper bool, now time.Time) string {
	expected := expectedRules(layer, doc, reporter, noHelper)
	if len(expected) == 0 {
		return "applied"
	}
	if !confirms(receipt, desiredHash, matches, now) {
		return "pending"
	}
	return receiptStatus(expected, receipt.rules)
}

// confirms receipt joriy versiyani tasdiqlaydi: xesh va qatlam mos, eskirmagan.
func confirms(receipt *receiptRow, desiredHash string, matches func(*jsonord.Obj) bool, now time.Time) bool {
	return receipt != nil && receipt.hash == desiredHash && (matches == nil || matches(receipt.applied)) && now.Sub(receipt.reportedAt) <= receiptStale
}

func receiptView(r *receiptRow, doc layerDoc, layer, reporter string, noHelper bool) *ReceiptView {
	if r == nil {
		return nil
	}
	return &ReceiptView{Applied: r.applied, Status: receiptStatus(expectedRules(layer, doc, reporter, noHelper), r.rules), Rules: r.rules, ReportedAt: httpx.Time(r.reportedAt)}
}

func (s *Service) receiptsOf(ctx context.Context, ids []string) (map[string][]*receiptRow, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT device_id, layer, reporter, content_hash, applied::text, rules::text, reported_at FROM policy_receipts WHERE device_id = ANY($1::uuid[])`, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]*receiptRow{}
	for rows.Next() {
		var device, applied, rules string
		var r receiptRow
		if err := rows.Scan(&device, &r.layer, &r.reporter, &r.hash, &applied, &rules, &r.reportedAt); err != nil {
			return nil, err
		}
		if r.applied, err = parseObj(applied); err != nil {
			return nil, err
		}
		if r.rules, err = parseObj(rules); err != nil {
			return nil, err
		}
		out[device] = append(out[device], &r)
	}
	return out, rows.Err()
}

// helperless policy-delivery.service.ts `helperless`: ChromeOS kengaytmasi yoki `os.restrictions` `unsupported` bo‘lgan qurilma.
// Hisobot yo‘q — helper bor deb hisoblanadi.
func (s *Service) helperless(ctx context.Context, ids []string) (map[string]bool, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT device_id, report::text FROM device_capabilities WHERE device_id = ANY($1::uuid[])`, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id, report string
		if err := rows.Scan(&id, &report); err != nil {
			return nil, err
		}
		parsed, err := parseObj(report)
		if err != nil {
			return nil, err
		}
		if path(parsed, "os") == "chromeos" || path(parsed, "capabilities", "os.restrictions", "state") == "unsupported" {
			out[id] = true
		}
	}
	return out, rows.Err()
}

// suspensionsOf suspension.service.ts `suspensionsOf(db, ids, now)`: qurilma → faol istisno (eng kech tugaydigani).
func suspensionsOf(ctx context.Context, db *sql.DB, ids []string, now time.Time) (map[string]*Lease, error) {
	rows, err := db.QueryContext(ctx, `SELECT d.device_id, s.id, s.ends_at FROM app_block_suspension_devices d JOIN app_block_suspensions s ON s.id = d.suspension_id
		WHERE d.device_id = ANY($1::uuid[]) AND s.cancelled_at IS NULL AND s.ends_at > $2 ORDER BY s.ends_at, s.id`, pq.Array(ids), now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]*Lease{}
	for rows.Next() {
		var device string
		var l Lease
		if err := rows.Scan(&device, &l.ID, &l.EndsAt); err != nil {
			return nil, err
		}
		out[device] = &l // o‘sish tartibida: oxirgi yozilgan — eng kech tugaydigan
	}
	return out, rows.Err()
}

// statusTarget policy-delivery.service.ts `#statusTarget`.
func (s *Service) statusTarget(ctx context.Context, a *access.Actor, corr string, roomID, siteID *string) (site string, room *string, err error) {
	if roomID != nil {
		on := audit.Target{TargetType: "room", TargetID: *roomID}
		if httpx.IsUUID(*roomID) {
			err = s.DB.QueryRowContext(ctx, `SELECT site_id FROM rooms WHERE id = $1 AND organization_id = $2`, *roomID, a.OrganizationID).Scan(&site)
		} else {
			err = sql.ErrNoRows
		}
		if err == sql.ErrNoRows {
			return "", nil, access.Deny(ctx, s.DB, a, corr, "policy.read", on, nil)
		}
		if err != nil {
			return "", nil, err
		}
		if err := access.Require(ctx, s.DB, a, corr, "policy.read", access.Target{OrganizationID: a.OrganizationID, SiteID: &site, RoomID: *roomID}, on); err != nil {
			return "", nil, err
		}
		return site, roomID, nil
	}
	if siteID == nil || !httpx.IsUUID(*siteID) {
		return "", nil, httpx.Validation
	}
	on := audit.Target{TargetType: "site", TargetID: *siteID}
	return *siteID, nil, access.Require(ctx, s.DB, a, corr, "policy.read", access.Target{OrganizationID: a.OrganizationID, SiteID: siteID}, on)
}
