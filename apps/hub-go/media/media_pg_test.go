package media

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

var clock = time.Date(2026, 12, 1, 9, 15, 0, 123_000_000, time.UTC)

// TS accessToken bilan bir xil baytlar (maydon tartibi, base64url, imzo).
func TestAccessTokenVectors(t *testing.T) {
	raw, err := os.ReadFile("../../../tests/migration/lesson-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		APIKey, APISecret string
		Tokens            []struct {
			Identity string
			Video    json.RawMessage
			NowMs    int64
			Token    string
		}
	}
	if err := json.Unmarshal(raw, &v); err != nil || len(v.Tokens) < 4 {
		t.Fatalf("vektorlar: %v", err)
	}
	cfg := Config{URL: "http://x", APIKey: v.APIKey, APISecret: v.APISecret}
	for _, c := range v.Tokens {
		grant := map[string]any{}
		json.Unmarshal(c.Video, &grant)
		var video any
		switch {
		case grant["roomCreate"] != nil:
			video = createGrant{RoomCreate: true}
		case grant["canPublishSources"] != nil:
			var g publishGrant
			json.Unmarshal(c.Video, &g)
			video = g
		default:
			var g watchGrant
			json.Unmarshal(c.Video, &g)
			video = g
		}
		if got := AccessToken(cfg, c.Identity, video, time.UnixMilli(c.NowMs)); got != c.Token {
			t.Errorf("%s:\n go %s\n ts %s", c.Identity, got, c.Token)
		}
	}
}

func TestParseConfig(t *testing.T) {
	secret := strings.Repeat("s", 32)
	if c, err := ParseConfig("", "", ""); c != nil || err != nil {
		t.Fatalf("o‘chiq: %v %v", c, err)
	}
	for name, args := range map[string][3]string{
		"https":      {"https://sfu:7880", "k", secret},
		"yo‘l":       {"http://sfu:7880/x", "k", secret},
		"kalit yo‘q": {"http://sfu:7880", "", secret},
		"qisqa sir":  {"http://sfu:7880", "k", "short"},
	} {
		if _, err := ParseConfig(args[0], args[1], args[2]); err == nil {
			t.Errorf("%s: qabul qilindi", name)
		}
	}
	if c, err := ParseConfig("http://sfu:7880", "k", secret); err != nil || c.URL != "http://sfu:7880" {
		t.Fatalf("yaroqli: %v %v", c, err)
	}
}

type fakeRooms struct {
	created []string
	err     error
}

func (f *fakeRooms) CreateRoom(_ context.Context, name string, _ int, _ time.Time) error {
	if f.err == nil {
		f.created = append(f.created, name)
	}
	return f.err
}

func (f *fakeRooms) DeleteRoom(context.Context, string, time.Time) error { return f.err }

type fixture struct {
	*testdb.Classroom
	svc    *Service
	rooms  *fakeRooms
	now    time.Time
	lesson string
	pc     string
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{Classroom: testdb.NewClassroom(t), rooms: &fakeRooms{}, now: clock}
	f.svc = &Service{DB: f.DB, Now: func() time.Time { return f.now }, Config: &Config{URL: "http://sfu:7880", APIKey: "APItest", APISecret: strings.Repeat("s", 40)},
		Rooms: f.rooms, PublicOrigin: "https://hub.example"}
	beat := clock
	f.pc = f.Device(t, f.Room, &beat)
	f.lesson = f.Lesson(t, f.Room, f.Teacher, clock)
	return f
}

func (f *fixture) actor(id string) *access.Actor {
	return &access.Actor{UserID: id, OrganizationID: f.Org, RoomIDs: []string{f.Room},
		Assignments: []access.Assignment{{Role: "teacher", OrganizationID: f.Org, SiteID: &f.Site}}}
}

func (f *fixture) count(t *testing.T, query string, args ...any) int {
	t.Helper()
	var n int
	if err := f.DB.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func claimsOf(t *testing.T, token string) (c struct {
	Iss, Sub string
	Nbf, Exp int64
	Video    map[string]any
}) {
	t.Helper()
	parts := strings.Split(token, ".")
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || len(parts) != 3 || json.Unmarshal(raw, &c) != nil {
		t.Fatalf("token: %v", err)
	}
	return c
}

func code(err error) (code, reason string) {
	var api *httpx.APIError
	if errors.As(err, &api) {
		return api.Code, api.Reason
	}
	return "", ""
}

func TestStartRenewStop(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	started, err := f.svc.Start(ctx, f.actor(f.Teacher), "c1", f.lesson, nil)
	if err != nil || started.Role != "publish" || started.URL != "wss://hub.example" {
		t.Fatalf("start: %+v %v", started, err)
	}
	c := claimsOf(t, started.Token)
	if c.Iss != "APItest" || c.Sub != f.Teacher || c.Nbf != clock.Unix()-10 || c.Exp != clock.Unix()+600 || c.Video["room"] != started.ShowID ||
		c.Video["canPublish"] != true || c.Video["canSubscribe"] != false || len(c.Video["canPublishSources"].([]any)) != 2 {
		t.Fatalf("claims: %+v", c)
	}
	if len(f.rooms.created) != 1 || f.rooms.created[0] != started.ShowID || started.ShowID == f.lesson {
		t.Fatalf("xona: %v", f.rooms.created)
	}
	if n := f.count(t, `SELECT count(*) FROM lessons WHERE id = $1 AND show_id = $2 AND show_seen_at = $3 AND show_device_id IS NULL`, f.lesson, started.ShowID, clock); n != 1 {
		t.Fatalf("dars holati: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.show_start' AND target_id = $1 AND result = 'succeeded' AND details = '{}'::jsonb`, f.lesson); n != 1 {
		t.Fatalf("audit: %d", n)
	}
	// Qayta boshlash: eski xona outbox orqali yopiladi, yangi id.
	second, err := f.svc.Start(ctx, f.actor(f.Teacher), "c2", f.lesson, nil)
	if err != nil || second.ShowID == started.ShowID {
		t.Fatalf("ikkinchi start: %+v %v", second, err)
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'media.close' AND payload = jsonb_build_object('roomName', $1::text)`, started.ShowID); n != 1 {
		t.Fatalf("media.close: %d", n)
	}
	// Eski ko‘rsatuv uchun renew 409 not_showing, stop esa jim 204 (hech narsa o‘zgarmaydi).
	err = f.svc.Renew(ctx, f.actor(f.Teacher), "c3", f.lesson, started.ShowID)
	if c, r := code(err); c != "conflict" || r != "not_showing" {
		t.Fatalf("eski renew: %v", err)
	}
	if err := f.svc.Stop(ctx, f.actor(f.Teacher), "c4", f.lesson, started.ShowID); err != nil {
		t.Fatal(err)
	}
	f.now = clock.Add(20 * time.Second)
	if err := f.svc.Renew(ctx, f.actor(f.Teacher), "c5", f.lesson, second.ShowID); err != nil {
		t.Fatalf("renew: %v", err)
	}
	f.now = clock.Add(20*time.Second + 30*time.Second)
	if err := f.svc.Renew(ctx, f.actor(f.Teacher), "c6", f.lesson, second.ShowID); err == nil {
		t.Fatal("lease tugagandan keyin renew o‘tdi")
	}
	if err := f.svc.Stop(ctx, f.actor(f.Teacher), "c7", f.lesson, second.ShowID); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM lessons WHERE id = $1 AND show_id IS NULL AND show_seen_at IS NULL AND show_device_id IS NULL`, f.lesson); n != 1 {
		t.Fatalf("to‘xtatilgan: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.show_stop' AND target_id = $1`, f.lesson); n != 1 {
		t.Fatalf("stop audit: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'media.close' AND payload = jsonb_build_object('roomName', $1::text)`, second.ShowID); n != 1 {
		t.Fatalf("stop media.close: %d", n)
	}
}

func TestStartGuards(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	if _, err := f.svc.Start(ctx, f.actor(f.Peer), "c1", f.lesson, nil); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("hamkasb: %v", err)
	}
	if _, err := f.svc.Start(ctx, f.actor(f.Teacher), "c2", "nope", nil); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("noma’lum dars: %v", err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'command.issue' AND result = 'denied' AND target_type = 'lesson'`); n != 2 {
		t.Fatalf("denied audit: %d", n)
	}
	f.rooms.err = errors.New("down")
	_, err := f.svc.Start(ctx, f.actor(f.Teacher), "c3", f.lesson, nil)
	if c, _ := code(err); c != "upstream_unavailable" {
		t.Fatalf("media server yo‘q: %v", err)
	}
	var apiErr *httpx.APIError
	if errors.As(err, &apiErr); apiErr.Message != "Media server is not available" {
		t.Fatalf("xabar: %q", apiErr.Message)
	}
	if n := f.count(t, `SELECT count(*) FROM lessons WHERE show_id IS NOT NULL`); n != 0 {
		t.Fatal("xato bilan ko‘rsatuv boshlandi")
	}
	f.rooms.err = nil
	unconfigured := *f.svc
	unconfigured.Config = nil
	if _, err := unconfigured.Start(ctx, f.actor(f.Teacher), "c4", f.lesson, nil); err == nil {
		t.Fatal("sozlanmagan media")
	} else if c, _ := code(err); c != "capability_unavailable" {
		t.Fatalf("sozlanmagan: %v", err)
	}
	f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = $2, end_reason = 'teacher' WHERE id = $1`, f.lesson, clock)
	if _, err := f.svc.Start(ctx, f.actor(f.Teacher), "c5", f.lesson, nil); err == nil {
		t.Fatal("tugagan dars")
	} else if c, r := code(err); c != "conflict" || r != "lesson_ended" {
		t.Fatalf("tugagan dars: %v", err)
	}
}

func TestStudentPresentation(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	outside := f.Device(t, f.OtherRoom, &clock)
	if _, err := f.svc.Start(ctx, f.actor(f.Teacher), "c1", f.lesson, &outside); err == nil {
		t.Fatal("darsda yo‘q kompyuter")
	} else if c, r := code(err); c != "conflict" || r != "not_in_lesson" {
		t.Fatalf("darsda yo‘q: %v", err)
	}
	f.now = clock.Add(30 * time.Second) // heartbeat endi stale
	if _, err := f.svc.Start(ctx, f.actor(f.Teacher), "c2", f.lesson, &f.pc); err == nil {
		t.Fatal("offline kompyuter")
	} else if c, _ := code(err); c != "device_offline" {
		t.Fatalf("offline: %v", err)
	}
	f.now = clock.Add(29 * time.Second)
	started, err := f.svc.Start(ctx, f.actor(f.Teacher), "c3", f.lesson, &f.pc)
	if err != nil || started.Role != "watch" {
		t.Fatalf("taqdimot: %+v %v", started, err)
	}
	if c := claimsOf(t, started.Token); c.Video["canPublish"] != false || c.Video["canSubscribe"] != true || c.Video["hidden"] != nil {
		t.Fatalf("o‘qituvchi tokeni: %+v", c)
	}
	if n := f.count(t, `SELECT count(*) FROM lessons WHERE id = $1 AND show_device_id = $2`, f.lesson, f.pc); n != 1 {
		t.Fatalf("taqdim etuvchi: %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE action = 'lesson.show_start' AND details = jsonb_build_object('deviceId', $1::text)`, f.pc); n != 1 {
		t.Fatalf("audit: %d", n)
	}
	// Taqdim etuvchi kompyuter faqat o‘z ekranini uzatadi; o‘qituvchi uchun bu yo‘l yopiq (expected berilganda).
	device := deviceauth.Device{ID: f.pc, OrganizationID: f.Org, SiteID: f.Site}
	got, err := f.svc.Watch(ctx, device, nil)
	if err != nil || got.Role != "publish" {
		t.Fatalf("taqdim etuvchi: %+v %v", got, err)
	}
	if c := claimsOf(t, got.Token); c.Sub != "presenter-"+started.ShowID || len(c.Video["canPublishSources"].([]any)) != 1 || c.Video["canPublishSources"].([]any)[0] != "screen_share" {
		t.Fatalf("taqdim etuvchi tokeni: %+v", c)
	}
	if _, err := f.svc.Watch(ctx, device, &started.ShowID); err == nil {
		t.Fatal("taqdim etuvchi tomoshabin yo‘li")
	} else if c, r := code(err); c != "conflict" || r != "not_showing" {
		t.Fatalf("taqdim etuvchi/expected: %v", err)
	}
	if _, err := f.svc.Status(ctx, device); err == nil {
		t.Fatal("o‘quvchi taqdimoti mahalliy ko‘ruvchiga ochiq")
	} else if c, r := code(err); c != "conflict" || r != "not_showing" {
		t.Fatalf("taqdimot holati: %v", err)
	}
}

func TestWatch(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	device := deviceauth.Device{ID: f.pc, OrganizationID: f.Org, SiteID: f.Site}
	notShowing := func(err error) {
		t.Helper()
		if c, r := code(err); c != "conflict" || r != "not_showing" {
			t.Fatalf("not_showing kutilgan: %v", err)
		}
	}
	_, err := f.svc.Watch(ctx, device, nil)
	notShowing(err)
	_, err = f.svc.Status(ctx, device)
	notShowing(err)
	started, err := f.svc.Start(ctx, f.actor(f.Teacher), "c1", f.lesson, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.now = clock.Add(time.Second)
	got, err := f.svc.Watch(ctx, device, nil)
	if err != nil || got.Role != "watch" || got.URL != "wss://hub.example" {
		t.Fatalf("watch: %+v %v", got, err)
	}
	c := claimsOf(t, got.Token)
	if c.Sub != f.pc || c.Video["room"] != started.ShowID || c.Video["canSubscribe"] != true || c.Video["canPublish"] != false || c.Video["hidden"] != true {
		t.Fatalf("watch tokeni: %+v", c)
	}
	if got, err := f.svc.Watch(ctx, device, &started.ShowID); err != nil || got.Role != "watch" {
		t.Fatalf("pinned: %+v %v", got, err)
	}
	if got, err := f.svc.Status(ctx, device); err != nil || *got != (ShowStatus{LessonID: f.lesson, ShowID: started.ShowID}) {
		t.Fatalf("status: %+v %v", got, err)
	}
	other := "22222222-2222-4222-8222-222222222222"
	_, err = f.svc.Watch(ctx, device, &other)
	notShowing(err)
	// Overlay qulfi, begona tashkilot qurilmasi va chiqarilgan a’zolik yo‘lni yopadi; lease tugashi ham.
	f.DB.Exec(`UPDATE lesson_devices SET overlay_locked = true WHERE device_id = $1`, f.pc)
	_, err = f.svc.Watch(ctx, device, &started.ShowID)
	notShowing(err)
	if _, err := f.svc.Watch(ctx, device, nil); err != nil {
		t.Fatalf("qulf expected’siz yo‘lni yopmaydi: %v", err)
	}
	_, err = f.svc.Status(ctx, device)
	notShowing(err)
	f.now = clock.Add(31 * time.Second)
	_, err = f.svc.Watch(ctx, device, nil)
	notShowing(err)
	unconfigured := *f.svc
	unconfigured.Config = nil
	_, err = unconfigured.Watch(ctx, device, nil)
	if c, _ := code(err); c != "capability_unavailable" {
		t.Fatalf("sozlanmagan: %v", err)
	}
}
