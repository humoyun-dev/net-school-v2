package policy

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/lib/pq"
)

const (
	// lessonPolicyLeaseSeconds spec §10: dars qatlami lease’i overlay bilan bir xil.
	lessonPolicyLeaseSeconds = 120
	// receiptStale shundan eski receipt holatni tasdiqlamaydi (Helper o‘zgarmagan receipt’ni har 300 s, Companion har 60 s yuboradi).
	receiptStale = 15 * time.Minute
)

var ruleKeys = []string{"web.blocked", "web.lesson", "browser.managed", "browser.incognito", "browser.devTools", "browser.onlyManaged",
	"os.standardUser", "os.blockAppInstall", "os.lockWallpaper"}

// Receipt contracts `policyReceiptSchema` natijasi.
type Receipt struct {
	Layer    string
	Revision Revision // baseline
	LessonID string   // lesson
	Version  int      // lesson
	Hash     string
	Rules    *jsonord.Obj
	Repaired []string // baseline; nil — maydon yo‘q
}

// ParseReceipt `z.discriminatedUnion('layer', [baseline, lesson])`: ikkalasi ham qat’iy obyekt.
func ParseReceipt(b httpx.Body) (*Receipt, bool) {
	layer, ok := b.Str("layer")
	if !ok || layer != "baseline" && layer != "lesson" {
		return nil, false
	}
	r := &Receipt{Layer: layer}
	hash, ok := b.Str("hash")
	if !ok || !httpx.IsSHA256Hex(hash) {
		return nil, false
	}
	r.Hash = hash
	var rules httpx.Body
	if !object(b["rules"], &rules) {
		return nil, false
	}
	r.Rules = jsonord.NewObj()
	for key, raw := range rules {
		var entry httpx.Body
		if !slices.Contains(ruleKeys, key) || !object(raw, &entry) || !entry.Within("state", "code") {
			return nil, false
		}
		state, ok := entry.Str("state")
		if !ok || state != "applied" && state != "failed" && state != "unsupported" {
			return nil, false
		}
		result := jsonord.NewObj()
		result.Set("state", state)
		if _, present := entry["code"]; present {
			code, ok := entry.Str("code")
			if !ok || !codePattern.MatchString(code) {
				return nil, false
			}
			result.Set("code", code)
		}
		r.Rules.Set(key, result)
	}
	if layer == "lesson" {
		if !b.Exactly([]string{"layer", "lessonId", "version", "hash", "rules"}) {
			return nil, false
		}
		id, ok := b.Str("lessonId")
		version, ok2 := httpx.Int(b["version"])
		if !ok || !ok2 || !httpx.StrictUUID(id) || version < 1 {
			return nil, false
		}
		r.LessonID, r.Version = id, int(version)
		return r, true
	}
	if !b.Within("layer", "revision", "hash", "rules", "repaired") {
		return nil, false
	}
	var revision httpx.Body // z.object: ortiqcha kalitlar tashlanadi
	if !object(b["revision"], &revision) {
		return nil, false
	}
	org, ok := httpx.Int(revision["org"])
	site, ok2 := httpx.Int(revision["site"])
	if !ok || !ok2 || org < 0 || site < 0 {
		return nil, false
	}
	r.Revision = Revision{Org: int(org), Site: int(site)}
	if raw, present := b["repaired"]; present {
		var items []json.RawMessage
		if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &items) != nil || len(items) > len(ruleKeys) {
			return nil, false
		}
		r.Repaired = make([]string, 0, len(items))
		for _, item := range items {
			var key string
			if len(item) == 0 || item[0] != '"' || json.Unmarshal(item, &key) != nil || !slices.Contains(ruleKeys, key) {
				return nil, false
			}
			r.Repaired = append(r.Repaired, key)
		}
	}
	return r, true
}

// PolicyDevice qurilma imzosi tekshiruvidan: hech qachon so‘rov maydonidan emas.
type PolicyDevice = deviceauth.Device

// DeviceLesson contracts `deviceLessonPolicySchema`.
type DeviceLesson struct {
	LessonID     string `json:"lessonId"`
	Version      int    `json:"version"`
	Hash         string `json:"hash"`
	Document     any    `json:"document"`
	LeaseSeconds int    `json:"leaseSeconds"`
}

// DevicePolicy contracts `devicePolicySchema` (GET /device/policy).
type DevicePolicy struct {
	Baseline *EffectiveBaseline `json:"baseline"`
	Lesson   *DeviceLesson      `json:"lesson"`
}

// HelperPolicy contracts `helperPolicySchema` (GET /device/helper/policy): faqat bazaviy qatlam, extension ID’lari, dars qatlami.
type HelperPolicy struct {
	Baseline           *EffectiveBaseline `json:"baseline"`
	Extensions         Extensions         `json:"extensions"`
	AppBlockSuspension *HelperSuspension  `json:"appBlockSuspension"`
	Lesson             *DeviceLesson      `json:"lesson"`
}

type Extensions struct {
	Chrome *string `json:"chrome"`
	Edge   *string `json:"edge"`
}

type HelperSuspension struct {
	ID               string `json:"id"`
	RemainingSeconds int    `json:"remainingSeconds"`
}

// DevicePolicy GET /device/policy.
func (s *Service) DevicePolicy(ctx context.Context, device PolicyDevice) (*DevicePolicy, error) {
	baseline, err := effectiveBaseline(ctx, s.DB, device.OrganizationID, device.SiteID)
	if err != nil {
		return nil, err
	}
	lesson, err := s.lessonPolicyOf(ctx, device)
	return &DevicePolicy{Baseline: baseline, Lesson: lesson}, err
}

// HelperPolicy GET /device/helper/policy.
func (s *Service) HelperPolicy(ctx context.Context, device PolicyDevice) (*HelperPolicy, error) {
	baseline, err := effectiveBaseline(ctx, s.DB, device.OrganizationID, device.SiteID)
	if err != nil {
		return nil, err
	}
	out := &HelperPolicy{Baseline: baseline, Extensions: s.Extensions}
	now := s.now()
	suspension, err := ActiveSuspension(ctx, s.DB, device.ID, now)
	if err != nil {
		return nil, err
	}
	if suspension != nil {
		out.AppBlockSuspension = &HelperSuspension{ID: suspension.ID, RemainingSeconds: remainingSeconds(suspension.EndsAt, now)}
	}
	out.Lesson, err = s.lessonPolicyOf(ctx, device)
	return out, err
}

func (s *Service) lessonPolicyOf(ctx context.Context, device PolicyDevice) (*DeviceLesson, error) {
	lessons, err := s.activeLessonsOf(ctx, []string{device.ID})
	if err != nil || lessons[device.ID] == "" {
		return nil, err
	}
	lessonID := lessons[device.ID]
	layer, err := current(ctx, s.DB, scope{device.OrganizationID, &device.SiteID, &lessonID, "lesson"})
	if err != nil || layer == nil {
		return nil, err
	}
	return &DeviceLesson{LessonID: lessonID, Version: layer.Version, Hash: layer.ContentHash, Document: layer.Document, LeaseSeconds: lessonPolicyLeaseSeconds}, nil
}

// activeLessonsOf lesson qatlami qurilma faol dars a’zosi bo‘lsa amalda (overlay qulfiga bog‘liq emas).
func (s *Service) activeLessonsOf(ctx context.Context, deviceIDs []string) (map[string]string, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT ld.device_id, ld.lesson_id FROM lesson_devices ld JOIN lessons l ON l.id = ld.lesson_id
		WHERE ld.device_id = ANY($1::uuid[]) AND ld.released_at IS NULL AND l.status = 'active'`, pq.Array(deviceIDs))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var device, lesson string
		if err := rows.Scan(&device, &lesson); err != nil {
			return nil, err
		}
		out[device] = lesson
	}
	return out, rows.Err()
}

// RecordReceipt PUT /device/policy/receipt va /device/helper/policy/receipt: receipt saqlanadi (xabar beruvchi bo‘yicha alohida);
// eski versiya natijasi yangisini bosmaydi.
func (s *Service) RecordReceipt(ctx context.Context, device PolicyDevice, reporter string, r *Receipt, corr string) error {
	applied := jsonord.NewObj()
	if r.Layer == "baseline" {
		applied.Set("org", float64(r.Revision.Org))
		applied.Set("site", float64(r.Revision.Site))
	} else {
		applied.Set("lessonId", r.LessonID)
		applied.Set("version", float64(r.Version))
	}
	appliedText, err := jsonord.Marshal(applied)
	if err != nil {
		return err
	}
	rulesText, err := jsonord.Marshal(r.Rules)
	if err != nil {
		return err
	}
	repaired := []string{}
	if r.Layer == "baseline" && r.Repaired != nil {
		repaired = r.Repaired
	}
	repairedText, err := jsonord.Marshal(repaired)
	if err != nil {
		return err
	}
	at := s.now()
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var stored sql.NullString
	err = tx.QueryRowContext(ctx, `SELECT applied::text FROM policy_receipts WHERE device_id = $1 AND layer = $2 AND reporter = $3 FOR UPDATE`,
		device.ID, r.Layer, reporter).Scan(&stored)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if err == nil {
		if prev, _ := parseObj(stored.String); isOlder(r, prev) {
			return nil
		}
		_, err = tx.ExecContext(ctx, `UPDATE policy_receipts SET applied = $4::jsonb, content_hash = $5, rules = $6::jsonb, repaired = $7::jsonb, reported_at = $8
			WHERE device_id = $1 AND layer = $2 AND reporter = $3`, device.ID, r.Layer, reporter, string(appliedText), r.Hash, string(rulesText), string(repairedText), at)
	} else {
		_, err = tx.ExecContext(ctx, `INSERT INTO policy_receipts (organization_id, site_id, device_id, layer, reporter, applied, content_hash, rules, repaired, reported_at)
			VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9::jsonb, $10)`, device.OrganizationID, device.SiteID, device.ID, r.Layer, reporter,
			string(appliedText), r.Hash, string(rulesText), string(repairedText), at)
	}
	if err != nil {
		return err
	}
	if r.Layer == "baseline" && len(r.Repaired) > 0 {
		org, site, id := device.OrganizationID, device.SiteID, device.ID
		err = audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &site, Action: "policy.drift_repaired", TargetType: "device", TargetID: id,
			Result: "succeeded", Details: map[string]any{"reporter": reporter, "rules": r.Repaired, "revision": map[string]any{"org": r.Revision.Org, "site": r.Revision.Site}}}, corr)
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

func parseObj(text string) (*jsonord.Obj, error) {
	v, err := jsonord.Parse([]byte(text))
	o, _ := v.(*jsonord.Obj)
	return o, err
}

func number(o *jsonord.Obj, key string) (float64, bool) {
	if o == nil {
		return 0, false
	}
	f, ok := o.Get(key).(float64)
	return f, ok
}

// isOlder policy-delivery.service.ts `#isOlder`: bazaviy revision orqaga ketmaydi (har komponent alohida monoton); dars qatlamida
// bir xil dars uchun eski versiya.
func isOlder(r *Receipt, stored *jsonord.Obj) bool {
	if stored == nil { // `applied` obyekt emas (buzilgan qator): solishtirib bo‘lmaydi, yangi receipt yoziladi
		return false
	}
	if r.Layer == "baseline" {
		org, okOrg := number(stored, "org")
		site, okSite := number(stored, "site")
		return okOrg && float64(r.Revision.Org) < org || okSite && float64(r.Revision.Site) < site
	}
	lesson, _ := stored.Get("lessonId").(string)
	version, ok := number(stored, "version")
	return lesson == r.LessonID && ok && float64(r.Version) < version
}
