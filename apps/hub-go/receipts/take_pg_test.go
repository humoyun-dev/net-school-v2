package receipts

import (
	"database/sql"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// Take Nest `#take` (long-poll) qoidalari: har tur seq tartibida, pending → sent bir marta voqea bilan, natijasiz file.deliver
// 60 soniyadan keyin qayta beriladi va jim turadi, yopilgan darsdan faqat message.show, xato bo‘lsa hech narsa o‘zgarmaydi.
func TestTake(t *testing.T) {
	db := testdb.New(t)
	ctx := t.Context()
	value := func(q string, args ...any) string {
		t.Helper()
		var v string
		if err := db.QueryRowContext(ctx, q, args...).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	org := value("INSERT INTO organizations (name) VALUES ('org') RETURNING id")
	site := value("INSERT INTO sites (organization_id,name) VALUES ($1,'site') RETURNING id", org)
	room := value("INSERT INTO rooms (organization_id,site_id,name) VALUES ($1,$2,'room') RETURNING id", org, site)
	teacher := value("INSERT INTO users (organization_id,username,display_name,password_hash) VALUES ($1,'t','t','x') RETURNING id", org)
	device := value("INSERT INTO devices (organization_id,site_id,room_id,hostname,public_key,key_fingerprint) VALUES ($1,$2,$3,'pc','k','f') RETURNING id", org, site, room)
	lesson := value("INSERT INTO lessons (organization_id,site_id,room_id,teacher_user_id,started_at,scheduled_end_at) VALUES ($1,$2,$3,$4,now(),now()+interval '1 hour') RETURNING id", org, site, room, teacher)
	now := time.Now().UTC().Truncate(time.Millisecond)
	expiry := now.Add(time.Minute)
	add := func(kind, payload, status string, expires, updated time.Time) string {
		t.Helper()
		id := value(`INSERT INTO commands (organization_id,site_id,lesson_id,issued_by,type,payload,issued_at,expires_at)
			VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8) RETURNING id`, org, site, lesson, teacher, kind, payload, now, expires)
		exec(`INSERT INTO command_targets (command_id,device_id,organization_id,status,updated_at) VALUES ($1,$2,$3,$4,$5)`, id, device, org, status, updated)
		return id
	}
	lock := add("overlay.lock", `{"message":"<b>"}`, "pending", expiry, now)
	file := add("file.deliver", `{"name":"a.pdf","fileId":"f","size":10}`, "acknowledged", expiry, now.Add(-61*time.Second))
	add("file.deliver", `{}`, "acknowledged", expiry, now.Add(-59*time.Second))
	unlock := add("overlay.unlock", `{}`, "sent", expiry, now)
	add("message.show", `{"text":"old"}`, "pending", now, now)
	add("message.show", `{"text":"done"}`, "acknowledged", expiry, now.Add(-time.Hour))
	add("overlay.lock", `{}`, "succeeded", expiry, now)
	ids := func(list []*DeviceCommand) []string {
		out := []string{}
		for _, m := range list {
			out = append(out, m.CommandID)
		}
		return out
	}
	counts := func() (events, outbox int) {
		t.Helper()
		if err := db.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM events), (SELECT count(*) FROM outbox)`).Scan(&events, &outbox); err != nil {
			t.Fatal(err)
		}
		return
	}

	got, err := Take(ctx, db, device, now)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{lock, file, unlock}; !slices.Equal(ids(got), want) {
		t.Fatalf("navbat: %v, kutilgan %v", ids(got), want)
	}
	// Payload jsonb tartibida va HTML escape’siz (Nest JSON.stringify kabi).
	raw, err := json.Marshal(got[1].Payload)
	if err != nil || string(raw) != `{"name":"a.pdf","size":10,"fileId":"f"}` {
		t.Fatalf("payload: %s %v", raw, err)
	}
	var status string
	var sentAt, updated sql.NullTime
	if err := db.QueryRowContext(ctx, `SELECT status, sent_at, updated_at FROM command_targets WHERE command_id=$1`, lock).Scan(&status, &sentAt, &updated); err != nil ||
		status != "sent" || !sentAt.Time.Equal(now) || !updated.Time.Equal(now) {
		t.Fatalf("lock: %s %v %v %v", status, sentAt, updated, err)
	}
	if updated := value(`SELECT (updated_at = $2)::text FROM command_targets WHERE command_id=$1`, file, now); updated != "true" {
		t.Fatal("qayta berilgan file.deliver jim qilinmadi")
	}
	if e, o := counts(); e != 1 || o != 1 {
		t.Fatalf("voqea/outbox: %d/%d", e, o)
	}
	if data := value(`SELECT data::text FROM events`); data != `{"status": "sent", "deviceId": "`+device+`", "commandId": "`+lock+`"}` {
		t.Fatalf("voqea: %s", data)
	}

	// Ack kelguncha sent qayta beriladi, yangi voqeasiz; file.deliver keyingi daqiqagacha jim.
	got, err = Take(ctx, db, device, now)
	if err != nil || !slices.Equal(ids(got), []string{lock, unlock}) {
		t.Fatalf("takror: %v %v", ids(got), err)
	}
	if e, o := counts(); e != 1 || o != 1 {
		t.Fatalf("takror voqea yozdi: %d/%d", e, o)
	}

	// Yopilgan dars: faqat qayta yuklash ogohlantirishi (message.show) boradi.
	exec(`UPDATE lessons SET status='ended', ended_at=now(), end_reason='teacher'`)
	warning := add("message.show", `{"text":"Qayta yuklanadi"}`, "pending", expiry, now)
	got, err = Take(ctx, db, device, now)
	if err != nil || !slices.Equal(ids(got), []string{warning}) {
		t.Fatalf("yopilgan dars: %v %v", ids(got), err)
	}

	// Outbox yozilmasa sent ham, voqea ham saqlanmaydi.
	fresh := add("message.show", `{"text":"x"}`, "pending", expiry, now)
	exec(`ALTER TABLE outbox ADD CONSTRAINT unavailable CHECK (false) NOT VALID`)
	if _, err := Take(ctx, db, device, now); err == nil {
		t.Fatal("outbox xatosida yetkazildi")
	}
	if s := value(`SELECT status FROM command_targets WHERE command_id=$1`, fresh); s != "pending" {
		t.Fatalf("rollback bo‘lmadi: %s", s)
	}
	if e, _ := counts(); e != 2 {
		t.Fatalf("voqealar: %d", e)
	}
}
