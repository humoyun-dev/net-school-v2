package campus

// Markaz tomoni: maktablar (hub’lar va tashkilotlar) orasidagi chegara va snapshot sonlari.

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
)

func TestCrossSchoolBoundaries(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	// a1 (newWorld) va a2 — bir tashkilotning hub’lari, b — boshqa tashkilotniki.
	device, pkg, _, install := w.software() // a1 maktab binolarini egallaydi
	a1, adminA, site := w.hubID, w.admin, w.school.Site
	a2, key2, _ := w.join("Kampus 3")
	orgB, userB := testdb.OrgUser(t, w.central.DB)
	adminB := &access.Actor{UserID: userB, OrganizationID: orgB, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: orgB}}}
	w.admin = adminB
	b, keyB, _ := w.join("Begona")
	w.admin = adminA

	stamp := w.now().UnixMilli()
	sync := func(what, hubID string, key ed25519.PrivateKey, siteID string, expected int) {
		t.Helper()
		body := strings.Replace(emptySync, `"sites":[]`, `"sites":[{"id":"`+siteID+`","name":"Bino"}]`, 1)
		body = strings.Replace(body, `"audit":[]`, `"audit":[{"id":"`+uuid.New()+`","siteId":null,"actorUserId":null,"action":"x",`+
			`"targetType":null,"targetId":null,"result":"succeeded","correlationId":"c","details":{},"at":"2026-12-09T10:00:00.000Z"}]`, 1)
		stamp++
		if got := w.send(hubID, key, stamp, body, body); got != expected {
			t.Fatalf("%s: HTTP %d, kutilgan %d", what, got, expected)
		}
	}
	owner := func(siteID string) string {
		return w.one(w.central.DB, `SELECT coalesce((SELECT hub_id::text FROM campus_sites WHERE site_id = $1), '-')`, siteID)
	}
	untouched := func(hubID string) {
		t.Helper()
		want(t, "hech narsa yozilmadi", w.one(w.central.DB, `SELECT (snapshot IS NULL AND last_sync_at IS NULL)::text || ' ' ||
			(SELECT count(*) FROM campus_audit_events WHERE hub_id = $1) FROM campus_hubs WHERE id = $1`, hubID), "true 0")
	}

	sync("markazning binosi", a2, key2, w.central.Site, 409)
	want(t, "markaz binosi egasiz", owner(w.central.Site), "-")
	untouched(a2)
	sync("jonli hubning binosi", a2, key2, site, 409)
	sync("jonli hubning binosi, boshqa tashkilot", b, keyB, site, 409)
	want(t, "egasi", owner(site), a1)
	untouched(a2)
	untouched(b)

	// Paket faqat amali bor hub’ga beriladi.
	action := install()
	denied := func(what string, err error) {
		t.Helper()
		// Xizmat access.ErrDenied, paket yo‘li esa to‘g‘ridan-to‘g‘ri API xatosini qaytaradi.
		var apiErr *httpx.APIError
		if !errors.Is(err, access.ErrDenied) && !(errors.As(err, &apiErr) && apiErr.Code == "scope_denied") {
			t.Fatalf("%s: %v, kutilgan scope_denied", what, err)
		}
	}
	download := func(hubID, org string) error {
		_, _, err := w.hubs.Package(ctx, Authenticated{ID: hubID, OrganizationID: org}, pkg.SHA256)
		return err
	}
	denied("boshqa hub paketi", download(a2, w.central.Org))
	denied("boshqa tashkilot paketi", download(b, orgB))
	if err := download(a1, w.central.Org); err != nil {
		t.Fatal(err)
	}

	// Boshqa tashkilot admini a1 ni ko‘rmaydi va boshqara olmaydi.
	_, err := w.hubs.Detail(ctx, adminB, "c", a1)
	denied("detail", err)
	_, err = w.hubs.ListActions(ctx, adminB, "c", a1, 10)
	denied("amallar", err)
	_, err = w.hubs.Audit(ctx, adminB, "c", a1, auditQuery{limit: 10})
	denied("audit", err)
	_, err = w.hubs.Cancel(ctx, adminB, "c", a1, action)
	denied("cancel", err)
	v, _ := jsonord.Parse([]byte(`{"kind":"power","payload":{"type":"reboot","scope":{"kind":"devices","deviceIds":["` + device + `"]},"confirmDeviceCount":1}}`))
	in, _ := parseAction(v)
	_, _, err = w.hubs.Create(ctx, adminB, "c", a1, "kalit-begona", in)
	denied("create", err)
	_, err = w.hubs.Revoke(ctx, adminB, "c", a1)
	denied("revoke", err)
	list, err := w.hubs.List(ctx, adminB, "c")
	if err != nil || len(list) != 1 || list[0].ID != b {
		t.Fatalf("begona ro‘yxat: %+v %v", list, err)
	}
	want(t, "amal joyida", w.action(action), "pending - 0")

	// Egalik faqat bekor qilingandan keyin va faqat o‘z tashkilotiga o‘tadi.
	if _, err := w.hubs.Revoke(ctx, adminA, "c", a1); err != nil {
		t.Fatal(err)
	}
	sync("bekor hubning binosi, boshqa tashkilot", b, keyB, site, 409)
	want(t, "egasi o‘zgarmadi", owner(site), a1)
	untouched(b)
	sync("bekor hubning binosi, o‘z tashkiloti", a2, key2, site, 200)
	want(t, "yangi egasi", owner(site), a2)
}

// Shartnomaga mos katta sonlar (bitta hub) tashkilotning markaz panelini buzmaydi: yig‘indi Nest’dagi kabi double.
func TestPolicyFailedDoesNotOverflow(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	w.exec(w.central.DB, `UPDATE campus_hubs SET snapshot = jsonb_build_object('devices', (SELECT jsonb_agg(jsonb_build_object(
		'online', true, 'policy', jsonb_build_object('failed', 9007199254740991))) FROM generate_series(1, 1100))) WHERE id = $1`, w.hubID)
	// Node: 1100 marta qo‘shilgan 2^53-1 ning JSON.stringify natijasi.
	check := func(what string, hub any, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if out, err := json.Marshal(hub); err != nil || !strings.Contains(string(out), `"policyFailed":9907919180215090000`) {
			t.Fatalf("%s: %.300s %v", what, out, err)
		}
	}
	list, err := w.hubs.List(ctx, w.admin, "c")
	check("ro‘yxat", list, err)
	detail, err := w.hubs.Detail(ctx, w.admin, "c", w.hubID)
	check("hub", detail, err)
	revoked, err := w.hubs.Revoke(ctx, w.admin, "c", w.hubID)
	check("revoke", revoked, err)
}
