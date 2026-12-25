package policy

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

func deviceApps(t *testing.T, raw string) ([]DeviceApp, bool) {
	t.Helper()
	var b httpx.Body
	if err := json.Unmarshal([]byte(raw), &b); err != nil {
		t.Fatal(err)
	}
	return ParseDeviceApps(b)
}

func TestDeviceAppsAreGroupedForTheAllowList(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	report := func(id, raw string) {
		t.Helper()
		apps, ok := deviceApps(t, raw)
		if !ok {
			t.Fatalf("rad etildi: %s", raw)
		}
		if err := f.svc.RecordApps(ctx, deviceauth.Device{ID: id, OrganizationID: f.Org, SiteID: f.Site}, apps); err != nil {
			t.Fatal(err)
		}
	}
	list := func(site *string) string {
		t.Helper()
		apps, err := f.svc.Apps(ctx, f.admin(), "c", site)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(apps)
		return string(raw)
	}
	if got := list(&f.Site); got != "[]" {
		t.Fatalf("bo‘sh ko‘lam: %s", got)
	}
	a, b, c, gone := f.Device(t, f.Room, &clock), f.Device(t, f.Room, &clock), f.Device(t, f.Room, &clock), f.Device(t, f.Room, &clock)
	report(a, `{"apps":[{"name":"Eski","works":true,"publisher":null,"product":null}]}`)
	report(a, `{"apps":[{"name":"Telegram","works":false,"publisher":"O=TELEGRAM","product":"TG"},{"name":"word","works":true,"publisher":null,"product":null}]}`)
	report(b, `{"apps":[{"name":" Telegram ","works":false,"publisher":"O=TELEGRAM","product":"TG"},{"name":"Word","works":true,"publisher":null,"product":null},{"name":"O‘yin","works":false,"publisher":null,"product":null}]}`)
	// Bitta kompyuterda qayta nomlangan yorliq hammaning ro‘yxatidagi nomni almashtirmaydi.
	report(c, `{"apps":[{"name":"!!!","works":false,"publisher":"O=TELEGRAM","product":"TG"}]}`)
	report(gone, `{"apps":[{"name":"Ketgan","works":true,"publisher":null,"product":null}]}`)
	if _, err := f.DB.Exec(`UPDATE devices SET retired_at = now() WHERE id = $1`, gone); err != nil {
		t.Fatal(err)
	}
	want := `[{"name":"Telegram","works":false,"publisher":"O=TELEGRAM","product":"TG","deviceCount":3},` +
		`{"name":"O‘yin","works":false,"publisher":null,"product":null,"deviceCount":1},` +
		`{"name":"Word","works":true,"publisher":null,"product":null,"deviceCount":2}]`
	var norm any
	_ = json.Unmarshal([]byte(want), &norm)
	plain, _ := json.Marshal(norm)
	var gotNorm any
	_ = json.Unmarshal([]byte(list(&f.Site)), &gotNorm)
	if got, _ := json.Marshal(gotNorm); string(got) != string(plain) {
		t.Fatalf("ro‘yxat:\n%s\nkutilgan:\n%s", got, plain)
	}
	if list(nil) != list(&f.Site) {
		t.Fatal("tashkilot ko‘lami bino bilan bir xil bo‘lishi kerak edi")
	}
	if _, err := f.svc.Apps(ctx, f.teacher(), "c", &f.Site); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("o‘qituvchi: %v", err)
	}
}

func TestDeviceAppsValidation(t *testing.T) {
	for _, raw := range []string{
		`{}`, `{"apps":null}`, `{"apps":{}}`, `{"apps":[],"x":1}`,
		`{"apps":[{"name":"X","works":false,"publisher":"O=X*","product":"Y"}]}`,
		`{"apps":[{"name":"X","works":false,"publisher":"CN=X","product":"Y"}]}`,
		`{"apps":[{"name":"X","works":false,"publisher":"O=X","product":null}]}`,
		`{"apps":[{"name":"X","works":false,"publisher":null,"product":"Y"}]}`,
		`{"apps":[{"name":"X","works":"no","publisher":null,"product":null}]}`,
		`{"apps":[{"name":"","works":true,"publisher":null,"product":null}]}`,
		`{"apps":[{"name":"X","works":true}]}`,
	} {
		if _, ok := deviceApps(t, raw); ok {
			t.Errorf("qabul qilindi: %s", raw)
		}
	}
}
