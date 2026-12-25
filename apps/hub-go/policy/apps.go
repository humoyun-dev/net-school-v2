package policy

import (
	"context"
	"encoding/json"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

const (
	maxDeviceApps = 200
	maxListedApps = 500
)

// DeviceApp contracts `deviceAppSchema`: kompyuterdagi dastur. Works: Program Files’da, taqiq paytida ham ishlaydi.
// Publisher nil: imzosi yo‘q, ruxsat berib bo‘lmaydi.
type DeviceApp struct {
	Name      string  `json:"name"`
	Works     bool    `json:"works"`
	Publisher *string `json:"publisher"`
	Product   *string `json:"product"`
}

// AppSummary ko‘lamdagi bitta dastur va u topilgan kompyuterlar soni.
type AppSummary struct {
	DeviceApp
	DeviceCount int `json:"deviceCount"`
}

// ParseDeviceApps `deviceAppsSchema` (qat’iy).
func ParseDeviceApps(b httpx.Body) ([]DeviceApp, bool) {
	var items []json.RawMessage
	if !b.Exactly([]string{"apps"}) || b["apps"][0] != '[' || json.Unmarshal(b["apps"], &items) != nil || len(items) > maxDeviceApps {
		return nil, false
	}
	apps := make([]DeviceApp, 0, len(items))
	for _, item := range items {
		var raw httpx.Body
		if !object(item, &raw) || !raw.Exactly([]string{"name", "works", "publisher", "product"}) {
			return nil, false
		}
		name, ok1 := jsText(raw, "name", 1, 80)
		works, ok2 := raw.Bool("works")
		if !ok1 || !ok2 || controlChars.MatchString(name) {
			return nil, false
		}
		app := DeviceApp{Name: name, Works: works}
		if string(raw["publisher"]) != "null" || string(raw["product"]) != "null" {
			publisher, ok1 := jsText(raw, "publisher", 3, 400)
			product, ok2 := jsText(raw, "product", 1, 200)
			if !ok1 || !ok2 || !validSigner(publisher, product) {
				return nil, false
			}
			app.Publisher, app.Product = &publisher, &product
		}
		apps = append(apps, app)
	}
	return apps, true
}

// RecordApps PUT /device/helper/apps: faqat oxirgi ro‘yxat saqlanadi, audit yozilmaydi (helper status kabi).
func (s *Service) RecordApps(ctx context.Context, device deviceauth.Device, apps []DeviceApp) error {
	raw, err := json.Marshal(apps)
	if err != nil {
		return err
	}
	_, err = s.DB.ExecContext(ctx, `INSERT INTO device_apps (device_id, organization_id, apps, reported_at) VALUES ($1, $2, $3::jsonb, $4)
		ON CONFLICT (device_id) DO UPDATE SET apps = excluded.apps, reported_at = excluded.reported_at`, device.ID, device.OrganizationID, string(raw), s.now())
	return err
}

// Apps GET /policies/apps: ko‘lamdagi kompyuterlarda topilgan dasturlar. Imzolisi nashriyot va mahsulot bo‘yicha, qolgani nom bo‘yicha guruhlanadi.
func (s *Service) Apps(ctx context.Context, a *access.Actor, corr string, siteID *string) ([]AppSummary, error) {
	sc, err := s.baselineScope(ctx, a, corr, siteID, "policy.manage")
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT mode() WITHIN GROUP (ORDER BY a->>'name' COLLATE "C") AS name, (a->>'works')::boolean AS works, a->>'publisher' AS publisher, a->>'product' AS product,
			count(DISTINCT d.id)::int AS devices
		FROM device_apps da JOIN devices d ON d.id = da.device_id, jsonb_array_elements(da.apps) a
		WHERE d.organization_id = $1 AND d.retired_at IS NULL AND ($2::uuid IS NULL OR d.site_id = $2)
		GROUP BY 2, 3, 4, CASE WHEN a->>'publisher' IS NULL THEN lower(a->>'name') END
		ORDER BY (a->>'publisher') IS NULL, works, devices DESC, name LIMIT $3`, sc.organizationID, sc.siteID, maxListedApps)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AppSummary{}
	for rows.Next() {
		var app AppSummary
		if err := rows.Scan(&app.Name, &app.Works, &app.Publisher, &app.Product, &app.DeviceCount); err != nil {
			return nil, err
		}
		out = append(out, app)
	}
	return out, rows.Err()
}
