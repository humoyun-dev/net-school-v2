package power

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/lib/pq"
)

// Scope contracts `powerScopeSchema` natijasi: IDs mijoz yuborgan tartibda (takrorlari bilan). Quvvat, dastur, hisob va
// taqiq istisnosi amallari shu ko‘lamdan foydalanadi (power-scope.ts).
type Scope struct {
	Kind string // organization | sites | rooms | devices
	IDs  []string
}

var scopeLists = map[string]struct {
	field string
	limit int
}{"sites": {"siteIds", 50}, "rooms": {"roomIds", 200}, "devices": {"deviceIds", 500}}

// ParseScope qat’iy diskriminatsiyalangan birlashma: kind va unga mos UUID ro‘yxati, ortiqcha kalit rad etiladi.
func ParseScope(raw json.RawMessage) (Scope, bool) {
	var b httpx.Body
	if json.Unmarshal(raw, &b) != nil {
		return Scope{}, false
	}
	kind, ok := b.Str("kind")
	if !ok {
		return Scope{}, false
	}
	if kind == "organization" {
		return Scope{Kind: kind}, b.Exactly([]string{"kind"})
	}
	list, known := scopeLists[kind]
	if !known || !b.Exactly([]string{"kind", list.field}) {
		return Scope{}, false
	}
	var items []json.RawMessage
	if raw := b[list.field]; len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &items) != nil || len(items) < 1 || len(items) > list.limit {
		return Scope{}, false
	}
	scope := Scope{Kind: kind, IDs: make([]string, len(items))}
	for i, item := range items {
		if len(item) == 0 || item[0] != '"' || json.Unmarshal(item, &scope.IDs[i]) != nil || !httpx.StrictUUID(scope.IDs[i]) {
			return Scope{}, false
		}
	}
	return scope, true
}

// Request zod chiqishi (idempotentlik hash’i va bazadagi `scope` ustuni uchun).
func (s Scope) Request() map[string]any {
	out := map[string]any{"kind": s.Kind}
	if list, ok := scopeLists[s.Kind]; ok {
		out[list.field] = s.IDs
	}
	return out
}

// Summary `scopeSummary`: audit uchun ixcham ko‘lam (500 ta id audit hajmidan oshmasin).
func (s Scope) Summary() map[string]any {
	if s.Kind == "organization" {
		return map[string]any{"kind": s.Kind}
	}
	return map[string]any{"kind": s.Kind, "count": len(s.IDs), "ids": s.IDs[:min(20, len(s.IDs))]}
}

// Queryer *sql.DB yoki *sql.Tx.
type Queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// Authorize `authorizeScope`: ko‘lamning har site’iga action ruxsati; organization — faqat org-wide admin. Noma’lum yoki
// begona id — ruxsatsizlik kabi audit qilingan 403. Ko‘lam site’larini tartiblab qaytaradi.
func Authorize(ctx context.Context, db *sql.DB, a *access.Actor, corr, action string, scope Scope, on audit.Target) ([]string, error) {
	org := a.OrganizationID
	require := func(site *string) error {
		return access.Require(ctx, db, a, corr, action, access.Target{OrganizationID: org, SiteID: site}, on)
	}
	if scope.Kind == "organization" {
		if err := require(nil); err != nil {
			return nil, err
		}
		return SiteIDs(ctx, db, org)
	}
	query, targetType := `SELECT id, id FROM sites WHERE organization_id = $1 AND id = ANY($2::uuid[])`, "site"
	switch scope.Kind {
	case "rooms":
		query, targetType = `SELECT id, site_id FROM rooms WHERE organization_id = $1 AND id = ANY($2::uuid[])`, "room"
	case "devices":
		query, targetType = `SELECT id, site_id FROM devices WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND retired_at IS NULL`, "device"
	}
	rows, err := db.QueryContext(ctx, query, org, pq.Array(scope.IDs))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := map[string]string{}
	for rows.Next() {
		var id, site string
		if err := rows.Scan(&id, &site); err != nil {
			return nil, err
		}
		found[id] = site
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Mijoz id’si bazadagi (kichik harfli) ko‘rinishi bilan aynan solishtiriladi, Nest kabi.
	for _, id := range scope.IDs {
		if _, ok := found[id]; !ok {
			return nil, access.Deny(ctx, db, a, corr, action, audit.Target{TargetType: targetType, TargetID: id}, nil)
		}
	}
	var sites []string
	for _, site := range found {
		if !slices.Contains(sites, site) {
			sites = append(sites, site)
		}
	}
	slices.Sort(sites)
	for _, site := range sites {
		if err := require(&site); err != nil {
			return nil, err
		}
	}
	return sites, nil
}

// SiteIDs tashkilotning barcha binolari (organization ko‘lami).
func SiteIDs(ctx context.Context, q Queryer, organizationID string) ([]string, error) {
	rows, err := q.QueryContext(ctx, `SELECT id FROM sites WHERE organization_id = $1`, organizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// Device `resolveScope` elementi; bound — mesh binding bor. Maydonlar previewHash’ga kiradi.
type Device struct {
	ID     string  `json:"id"`
	SiteID string  `json:"siteId"`
	RoomID *string `json:"roomId"`
	Bound  bool    `json:"bound"`
}

// Resolve `resolveScope`: joriy holat bo‘yicha qurilmalar (retired chiqariladi), id tartibida.
func Resolve(ctx context.Context, q Queryer, organizationID string, scope Scope) ([]Device, error) {
	where, args := "", []any{organizationID}
	// Noma’lum tur butun tashkilotga aylanmasin.
	column, known := map[string]string{"organization": "", "sites": "d.site_id", "rooms": "d.room_id", "devices": "d.id"}[scope.Kind]
	if !known {
		return nil, fmt.Errorf("power: unknown scope kind %q", scope.Kind)
	}
	if column != "" {
		where, args = " AND "+column+" = ANY($2::uuid[])", append(args, pq.Array(scope.IDs))
	}
	rows, err := q.QueryContext(ctx, `SELECT d.id, d.site_id, d.room_id, b.device_id IS NOT NULL FROM devices d
		LEFT JOIN mesh_bindings b ON b.device_id = d.id WHERE d.organization_id = $1 AND d.retired_at IS NULL`+where+` ORDER BY d.id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Device{}
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.ID, &d.SiteID, &d.RoomID, &d.Bound); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// CanManage amal yoki jadvalni ko‘rish/o‘zgartirish: ko‘lamning hamma site’iga ruxsat (organization — org admin).
func CanManage(a access.Actor, organizationID, scopeKind string, siteIDs []string, action string) bool {
	if a.OrganizationID != organizationID {
		return false
	}
	if scopeKind == "organization" {
		return access.Authorize(a, action, access.Target{OrganizationID: organizationID})
	}
	for _, site := range siteIDs {
		if !access.Authorize(a, action, access.Target{OrganizationID: organizationID, SiteID: &site}) {
			return false
		}
	}
	return true
}

// VisibleSites `visibleSitesFilter`: all=true — org-wide school_admin hammasini ko‘radi; aks holda shu site’lar (bo‘sh bo‘lishi mumkin).
func VisibleSites(a access.Actor) (sites []string, all bool) {
	sites = []string{}
	for _, x := range a.Assignments {
		if x.OrganizationID != a.OrganizationID {
			continue
		}
		if x.Role == "school_admin" && x.SiteID == nil {
			return nil, true
		}
		if (x.Role == "school_admin" || x.Role == "it_support") && x.SiteID != nil && !slices.Contains(sites, *x.SiteID) {
			sites = append(sites, *x.SiteID)
		}
	}
	return sites, false
}

// RequireConfirmation `requireConfirmation`: ko‘p qurilmali amalda admin ko‘rgan son joriy songa aynan teng bo‘lishi shart (spec §7.1).
func RequireConfirmation(count int, confirmed *int) error {
	if count > 1 && (confirmed == nil || *confirmed != count) {
		return &httpx.APIError{Code: "confirmation_required"}
	}
	return nil
}
