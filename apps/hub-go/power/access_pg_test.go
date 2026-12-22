package power

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
)

// afixture ikki bino: own — IT xodimining binosidagi qurilma, foreign — boshqa binoniki.
type afixture struct {
	*testdb.Classroom
	t            *testing.T
	s            *Service
	admin, it    *access.Actor
	own, foreign string
}

func newAccess(t *testing.T) *afixture {
	c := testdb.NewClassroom(t)
	f := &afixture{Classroom: c, t: t, s: &Service{DB: c.DB}, own: c.Device(t, c.Room, nil), foreign: c.Device(t, "", nil)}
	if _, err := c.DB.Exec(`UPDATE devices SET site_id = $2 WHERE id = $1`, f.foreign, c.OtherSite); err != nil {
		t.Fatal(err)
	}
	f.admin = &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: c.Org}}}
	f.it = &access.Actor{UserID: c.SiteAdmin, OrganizationID: c.Org,
		Assignments: []access.Assignment{{Role: "it_support", OrganizationID: c.Org, SiteID: &c.Site}}}
	return f
}

func (f *afixture) count(query string) (n int) {
	f.t.Helper()
	if err := f.DB.QueryRow(`SELECT count(*) FROM ` + query).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f *afixture) denied(label string, err error) {
	f.t.Helper()
	if !errors.Is(err, access.ErrDenied) {
		f.t.Errorf("%s: %v, scope_denied kutilgan", label, err)
	}
}

func (f *afixture) create(a *access.Actor, in Request) (string, error) {
	f.t.Helper()
	status, body, err := f.s.Create(f.t.Context(), a, "corr", uuid.New(), in)
	if err != nil {
		return "", err
	}
	var out struct{ ID string }
	if err := json.Unmarshal(body, &out); err != nil || status != 202 {
		f.t.Fatal(status, err)
	}
	return out.ID, nil
}

func devicesScope(ids ...string) Scope { return Scope{Kind: "devices", IDs: ids} }

// power-actions.test.ts "site it_support may target its own site and not another".
func TestSiteSupportActsOnlyOnOwnSite(t *testing.T) {
	f := newAccess(t)
	if _, err := f.create(f.it, Request{Type: "sleep", Scope: Scope{Kind: "rooms", IDs: []string{f.Room}}}); err != nil {
		t.Fatal(err)
	}
	two := 2
	for label, scope := range map[string]Scope{
		"begona qurilma": devicesScope(f.foreign),
		"noma’lum id":    devicesScope(uuid.New()),
		"aralash":        devicesScope(f.own, f.foreign),
		"begona bino":    {Kind: "sites", IDs: []string{f.OtherSite}},
		"tashkilot":      {Kind: "organization"},
	} {
		in := Request{Type: "sleep", Scope: scope, Confirm: &two}
		_, err := f.create(f.it, in)
		f.denied(label, err)
		_, err = f.s.Preview(t.Context(), f.it, "corr", in)
		f.denied(label+" preview", err)
	}
	if got := f.count(`power_actions`); got != 1 {
		t.Errorf("amallar: %d", got)
	}
	if got := f.count(`audit_events WHERE action = 'power.manage' AND result = 'denied'`); got != 10 {
		t.Errorf("rad auditi: %d", got)
	}
}

// power-actions.test.ts "list hides actions on sites the actor cannot manage".
func TestSiteSupportSeesOnlyOwnSiteActions(t *testing.T) {
	f := newAccess(t)
	own, err := f.create(f.admin, Request{Type: "reboot", Scope: devicesScope(f.own)})
	if err != nil {
		t.Fatal(err)
	}
	other, err := f.create(f.admin, Request{Type: "reboot", Scope: devicesScope(f.foreign)})
	if err != nil {
		t.Fatal(err)
	}
	org := Request{Type: "reboot", Scope: Scope{Kind: "organization"}}
	preview, err := f.s.Preview(t.Context(), f.admin, "corr", org)
	if err != nil {
		t.Fatal(err)
	}
	org.Confirm, org.PreviewToken = &preview.DeviceCount, &preview.PreviewToken
	whole, err := f.create(f.admin, org)
	if err != nil {
		t.Fatal(err)
	}
	visible, err := f.s.List(t.Context(), f.it, 50)
	if err != nil || len(visible) != 1 || visible[0].ID != own {
		t.Fatalf("it ro‘yxati: %d %v", len(visible), err)
	}
	if all, err := f.s.List(t.Context(), f.admin, 50); err != nil || len(all) != 3 {
		t.Fatalf("admin ro‘yxati: %d %v", len(all), err)
	}
	for _, id := range []string{other, whole} {
		_, err = f.s.Get(t.Context(), f.it, "corr", id)
		f.denied("get "+id, err)
		_, err = f.s.Cancel(t.Context(), f.it, "corr", id)
		f.denied("cancel "+id, err)
	}
	mine, err := f.s.Get(t.Context(), f.it, "corr", own)
	if err != nil || mine.Targets == nil || len(*mine.Targets) != 1 || (*mine.Targets)[0].DeviceID != f.own {
		t.Fatalf("o‘z amali: %+v %v", mine, err)
	}
	if got := f.count(`power_action_targets WHERE status = 'cancelled'`); got != 0 {
		t.Errorf("begona amal bekor qilindi: %d", got)
	}
}

// power-schedules.test.ts "site it_support cannot see or change another site's schedule".
func TestSiteSupportCannotTouchOtherSiteSchedule(t *testing.T) {
	f := newAccess(t)
	rule := Rule{DaysOfWeek: []int{1, 2, 3, 4, 5}, TimeOfDay: "19:00", Timezone: "Asia/Tashkent"}
	schedule := func(a *access.Actor, site string) (string, error) {
		status, body, err := f.s.CreateSchedule(t.Context(), a, "corr", uuid.New(),
			Request{Type: "shutdown", Scope: Scope{Kind: "sites", IDs: []string{site}}, Rule: &rule})
		if err != nil {
			return "", err
		}
		var out struct{ ID string }
		if err := json.Unmarshal(body, &out); err != nil || status != 201 {
			t.Fatal(status, err)
		}
		return out.ID, nil
	}
	own, err := schedule(f.it, f.Site)
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := schedule(f.admin, f.OtherSite)
	if err != nil {
		t.Fatal(err)
	}
	list, err := f.s.ListSchedules(t.Context(), f.it)
	if err != nil || len(list) != 1 || list[0].ID != own {
		t.Fatalf("it jadvallari: %+v %v", list, err)
	}
	off := false
	_, err = f.s.UpdateSchedule(t.Context(), f.it, "corr", foreign, update{Enabled: &off})
	f.denied("o‘zgartirish", err)
	f.denied("o‘chirish", f.s.RemoveSchedule(t.Context(), f.it, "corr", foreign))
	_, err = schedule(f.it, f.OtherSite)
	f.denied("yaratish", err)
	if got := f.count(`power_schedules WHERE enabled`); got != 2 {
		t.Errorf("jadvallar: %d", got)
	}
	if got := f.count(`audit_events WHERE action = 'power.manage' AND result = 'denied'`); got != 3 {
		t.Errorf("rad auditi: %d", got)
	}
}

// Noma’lum ko‘lam turi butun tashkilotni tanlamaydi (fail closed).
func TestResolveRejectsUnknownScope(t *testing.T) {
	f := newAccess(t)
	found, err := Resolve(t.Context(), f.DB, f.Org, Scope{Kind: "building", IDs: []string{f.Site}})
	if err == nil || len(found) != 0 {
		t.Fatalf("%d qurilma, %v", len(found), err)
	}
	if found, err = Resolve(t.Context(), f.DB, f.Org, Scope{Kind: "organization"}); err != nil || len(found) != 2 {
		t.Fatalf("organization: %d %v", len(found), err)
	}
}

// Boshqa tashkilot: faqat SQL’dagi organization_id filtri to‘sadi (o‘z tashkilotidagi org admin hamma binoga ruxsatli).
func TestOtherOrganizationIsInvisible(t *testing.T) {
	f := newAccess(t)
	org, user := testdb.OrgUser(t, f.DB)
	outsider := &access.Actor{UserID: user, OrganizationID: org,
		Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: org}}}
	var room string
	if err := f.DB.QueryRow(`WITH s AS (INSERT INTO sites (organization_id, name) VALUES ($1, 'Begona') RETURNING id)
		INSERT INTO rooms (organization_id, site_id, name) SELECT $1, id, '1' FROM s RETURNING id`, org).Scan(&room); err != nil {
		t.Fatal(err)
	}
	action, err := f.create(f.admin, Request{Type: "reboot", Scope: devicesScope(f.own)})
	if err != nil {
		t.Fatal(err)
	}
	rule := Rule{DaysOfWeek: []int{1}, TimeOfDay: "19:00", Timezone: "Asia/Tashkent"}
	status, body, err := f.s.CreateSchedule(t.Context(), f.admin, "corr", uuid.New(),
		Request{Type: "shutdown", Scope: Scope{Kind: "sites", IDs: []string{f.Site}}, Rule: &rule})
	var schedule struct{ ID string }
	if err != nil || status != 201 || json.Unmarshal(body, &schedule) != nil {
		t.Fatal(status, err)
	}

	_, err = f.s.Get(t.Context(), outsider, "corr", action)
	f.denied("get", err)
	_, err = f.s.Cancel(t.Context(), outsider, "corr", action)
	f.denied("cancel", err)
	off := false
	_, err = f.s.UpdateSchedule(t.Context(), outsider, "corr", schedule.ID, update{Enabled: &off})
	f.denied("jadval patch", err)
	f.denied("jadval delete", f.s.RemoveSchedule(t.Context(), outsider, "corr", schedule.ID))
	rooms := Request{Type: "sleep", Scope: Scope{Kind: "rooms", IDs: []string{room}}}
	_, err = f.create(f.admin, rooms)
	f.denied("begona xona", err)
	_, err = f.s.Preview(t.Context(), f.admin, "corr", rooms)
	f.denied("begona xona preview", err)
	if got := f.count(`power_schedules WHERE enabled`); got != 1 {
		t.Errorf("jadval o‘zgardi: %d", got)
	}
	if got := f.count(`power_action_targets WHERE status = 'cancelled'`); got != 0 {
		t.Errorf("begona amal bekor qilindi: %d", got)
	}
}

// power.service.ts `confirmedDevices`: markaz amalida preview token talab qilinmaydi, lekin qurilmalar soni baribir
// aynan bo‘lishi shart; audit’ga markaz aktori yoziladi.
func TestCentralActorSkipsOnlyThePreviewToken(t *testing.T) {
	f := newAccess(t)
	second := f.Device(t, f.Room, nil)
	central := *f.admin
	central.Central = &access.CentralActor{ID: uuid.New(), Name: "Markaz IT"}
	two, three := 2, 3
	in := func(confirm *int) Request {
		return Request{Type: "reboot", Scope: devicesScope(f.own, second), Confirm: confirm}
	}
	for label, confirm := range map[string]*int{"noto‘g‘ri son": &three, "sonsiz": nil} {
		if _, err := f.create(&central, in(confirm)); !confirmationRequired(err) {
			t.Errorf("%s: %v", label, err)
		}
	}
	if _, err := f.create(f.admin, in(&two)); !confirmationRequired(err) {
		t.Errorf("mahalliy admin tokensiz: %v", err)
	}
	if _, err := f.create(&central, in(&two)); err != nil {
		t.Fatal(err)
	}
	var id, name string
	if err := f.DB.QueryRow(`SELECT details->'centralActor'->>'id', details->'centralActor'->>'name' FROM audit_events
		WHERE action = 'power.request'`).Scan(&id, &name); err != nil || id != central.Central.ID || name != "Markaz IT" {
		t.Errorf("centralActor: %q %q %v", id, name, err)
	}
}

func confirmationRequired(err error) bool {
	var api *httpx.APIError
	return errors.As(err, &api) && api.Code == "confirmation_required"
}
