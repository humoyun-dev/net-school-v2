package policy

// Kampus snapshot’i (campus-link.service.ts) uchun o‘qishlar.

import (
	"context"
	"encoding/json"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// Counts qurilmaning bazaviy siyosat qoidalari soni holat bo‘yicha.
type Counts struct {
	Applied     int `json:"applied"`
	Failed      int `json:"failed"`
	Unsupported int `json:"unsupported"`
	Pending     int `json:"pending"`
}

// BaselineSummary policy-delivery.service.ts `baselineSummary`: tasdiqlanmagan receipt — pending, tasdiqlangan receipt’da
// yo‘q qoida — failed.
func (s *Service) BaselineSummary(ctx context.Context, organizationID, siteID string, ids []string) (map[string]Counts, error) {
	out := make(map[string]Counts, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	baseline, err := effectiveBaseline(ctx, s.DB, organizationID, siteID)
	if err != nil {
		return nil, err
	}
	receipts, err := s.receiptsOf(ctx, ids)
	if err != nil {
		return nil, err
	}
	noHelper, err := s.helperless(ctx, ids)
	if err != nil {
		return nil, err
	}
	now := s.now()
	doc := layerDoc{baseline: baseline.Document}
	for _, id := range ids {
		var c Counts
		for _, reporter := range []string{"companion", "helper"} {
			var receipt *receiptRow
			for _, r := range receipts[id] {
				if r.layer == "baseline" && r.reporter == reporter {
					receipt = r
					break
				}
			}
			confirmed := confirms(receipt, baseline.Hash, nil, now)
			for _, rule := range expectedRules("baseline", doc, reporter, noHelper[id]) {
				if !confirmed {
					c.Pending++
					continue
				}
				switch ruleState(receipt.rules, rule) {
				case "applied":
					c.Applied++
				case "unsupported":
					c.Unsupported++
				case "pending":
					c.Pending++
				default:
					c.Failed++
				}
			}
		}
		out[id] = c
	}
	return out, nil
}

// SiteBaseline bino qatlamining joriy versiyasi va shartnomaga mos hujjati; versiya yo‘q yoki eski hujjat
// shartnomaga mos kelmasa ok=false (bitta bino butun sinxronlashni to‘xtatmasin).
func (s *Service) SiteBaseline(ctx context.Context, organizationID, siteID string) (version int, document *jsonord.Obj, ok bool, err error) {
	v, err := current(ctx, s.DB, scope{organizationID: organizationID, siteID: &siteID, layer: "baseline"})
	if err != nil || v == nil {
		return 0, nil, false, err
	}
	text, err := jsonord.Marshal(v.Document)
	if err != nil {
		return 0, nil, false, err
	}
	var body httpx.Body
	if json.Unmarshal(text, &body) != nil {
		return 0, nil, false, nil
	}
	document, ok = ParseBaselineDocument(body)
	return v.Version, document, ok, nil
}
