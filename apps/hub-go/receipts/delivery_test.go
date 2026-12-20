package receipts

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

func TestTakeMessage(t *testing.T) {
	db := receiptTestDB(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	device := deviceauth.Device{ID: "00000000-0000-4000-8000-000000000001", OrganizationID: "00000000-0000-4000-8000-000000000002", SiteID: "00000000-0000-4000-8000-000000000003", KeyFingerprint: "fixture-key"}
	const room = "00000000-0000-4000-8000-000000000004"
	const lesson = "00000000-0000-4000-8000-000000000005"
	const other = "00000000-0000-4000-8000-000000000006"
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	const teacher = "00000000-0000-4000-8000-000000000007"
	exec("INSERT INTO organizations (id,name) VALUES ($1,'fixture')", device.OrganizationID)
	exec("INSERT INTO sites (id,organization_id,name) VALUES ($1,$2,'site')", device.SiteID, device.OrganizationID)
	exec("INSERT INTO rooms (id,organization_id,site_id,name) VALUES ($1,$2,$3,'room'),($4,$2,$3,'other')", room, device.OrganizationID, device.SiteID, other)
	exec("INSERT INTO users (id,organization_id,username,display_name,password_hash) VALUES ($1,$2,'t','teacher','fixture')", teacher, device.OrganizationID)
	exec("INSERT INTO devices (id,organization_id,site_id,room_id,key_fingerprint,hostname,public_key) VALUES ($1,$2,$3,$4,$5,'device','fixture')", device.ID, device.OrganizationID, device.SiteID, room, device.KeyFingerprint)
	exec("INSERT INTO lessons (id,organization_id,site_id,room_id,teacher_user_id,started_at,scheduled_end_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", lesson, device.OrganizationID, device.SiteID, room, teacher, now, now.Add(time.Hour))
	exec("INSERT INTO lesson_devices (lesson_id,device_id,organization_id,site_id) VALUES ($1,$2,$3,$4)", lesson, device.ID, device.OrganizationID, device.SiteID)
	exec("SELECT setval(pg_get_serial_sequence('commands','seq'), 9007199254740993, false)")
	add := func(kind, payload, status string, expiry time.Time) (id, seq string) {
		t.Helper()
		err := db.QueryRowContext(ctx, `
			INSERT INTO commands (lesson_id, organization_id, site_id, type, payload, issued_at, expires_at, issued_by)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, seq::text`,
			lesson, device.OrganizationID, device.SiteID, kind, payload, now, expiry, teacher).Scan(&id, &seq)
		if err != nil {
			t.Fatal(err)
		}
		exec("INSERT INTO command_targets (command_id,device_id,organization_id,status,updated_at) VALUES ($1,$2,$3,$4,$5)", id, device.ID, device.OrganizationID, status, now)
		return
	}
	expiry := now.Add(time.Minute)
	add("overlay.lock", `{"text":"skip"}`, "pending", expiry)
	add("message.show", `{"text":"expired"}`, "pending", now)
	add("message.show", `{"text":"done"}`, "acknowledged", expiry)
	add("message.show", `{"text":"a","extra":1}`, "pending", expiry)
	add("message.show", `{"text":42}`, "pending", expiry)
	add("message.show", `{"text":""}`, "pending", expiry)
	add("message.show", `{"text":"`+strings.Repeat("😀", 251)+`"}`, "pending", expiry)
	body := strings.Repeat("😀", 250)
	first, sequence := add("message.show", `{"text":"`+body+`"}`, "pending", expiry)
	last, _ := add("message.show", `{"text":"next"}`, "pending", expiry)
	take := func(principal deviceauth.Device, at time.Time) *Message {
		t.Helper()
		m, err := TakeMessage(ctx, db, principal, at)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	// Outbox yozilmasa status ham, avval yozilgan event ham saqlanmasligi kerak.
	exec("ALTER TABLE outbox ADD CONSTRAINT unavailable CHECK (false)")
	if m, err := TakeMessage(ctx, db, device, now); err == nil || m != nil {
		t.Fatal("outbox xatosida yetkazildi")
	}
	exec("ALTER TABLE outbox DROP CONSTRAINT unavailable")

	type result struct {
		m   *Message
		err error
	}
	results := make(chan result, 8)
	for range cap(results) {
		go func() {
			m, err := TakeMessage(ctx, db, device, now)
			results <- result{m, err}
		}()
	}
	for range cap(results) {
		r := <-results
		if r.err != nil || r.m == nil || r.m.CommandID != first || !r.m.ExpiresAt.Equal(expiry) {
			t.Fatalf("parallel yetkazish: %v, %v", r.m, r.err)
		}
	}
	replay := take(device, now.Add(time.Second))
	raw, err := json.Marshal(replay)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"commandId": first, "targetDeviceId": device.ID, "lessonId": lesson, "sequence": sequence,
		"issuedAt": "2026-12-21T10:00:00.000Z", "expiresAt": "2026-12-21T10:01:00.000Z",
		"type": "message.show", "payload": map[string]any{"text": body},
	}
	if !reflect.DeepEqual(wire, want) {
		t.Fatalf("v1 javobi mos kelmadi: %v", wire)
	}

	// Allaqachon sent bo'lsa ham doira va enrollment har safar bazadan tekshiriladi.
	for _, tc := range []struct {
		table, column     string
		changed, original any
	}{
		{"devices", "room_id", other, room},
		{"devices", "retired_at", now, nil},
		{"devices", "key_fingerprint", "new-key", device.KeyFingerprint},
		{"lesson_devices", "released_at", now, nil},
		{"lesson_devices", "organization_id", other, device.OrganizationID},
	} {
		update := "UPDATE " + tc.table + " SET " + tc.column + "=$1"
		exec(update, tc.changed)
		if take(device, now) != nil {
			t.Fatalf("doira buzildi: %s.%s", tc.table, tc.column)
		}
		if tc.column == "key_fingerprint" {
			rotated := device
			rotated.KeyFingerprint = "new-key"
			if m := take(rotated, now); m == nil || m.CommandID != first {
				t.Fatal("yangi kalit uchun qayta yetkazilmadi")
			}
		}
		exec(update, tc.original)
	}
	exec("UPDATE lessons SET status='ended', ended_at=$1, end_reason='teacher'", now)
	if take(device, now) != nil {
		t.Fatal("tugagan dars xabari qayta yetkazildi")
	}
	exec("UPDATE lessons SET status='active', ended_at=NULL, end_reason=NULL")
	for _, field := range []string{"device", "org", "site"} {
		principal := device
		switch field {
		case "device":
			principal.ID = other
		case "org":
			principal.OrganizationID = other
		case "site":
			principal.SiteID = other
		}
		if take(principal, now) != nil {
			t.Fatalf("begona %s uchun yetkazildi", field)
		}
	}
	if take(device, expiry) != nil {
		t.Fatal("TTL tugaganida yetkazildi")
	}

	var sentAt, updatedAt time.Time
	var events, outbox int
	if err := db.QueryRowContext(ctx, `
		SELECT sent_at, updated_at, (SELECT count(*) FROM events), (SELECT count(*) FROM outbox)
		FROM command_targets WHERE command_id=$1 AND status='sent'`, first).Scan(&sentAt, &updatedAt, &events, &outbox); err != nil {
		t.Fatal(err)
	}
	if !sentAt.Equal(now) || !updatedAt.Equal(now) || events != 1 || outbox != 1 {
		t.Fatal("sent qayta yozildi yoki hodisa soni noto'g'ri")
	}
	exec("UPDATE command_targets SET status='acknowledged' WHERE command_id=$1", first)
	if m := take(device, now); m == nil || m.CommandID != last {
		t.Fatal("ack dan keyin navbat siljimadi")
	}
	// Birinchi target uchun tranzaksiya kechiksa, u rollback bo'ladi va hali yaroqli keyingi xabar qaytadi.
	exec("UPDATE command_targets SET status='acknowledged' WHERE command_id=$1", last)
	short, _ := add("message.show", `{"text":"short"}`, "pending", now.Add(10*time.Millisecond))
	next, _ := add("message.show", `{"text":"last"}`, "pending", expiry)
	exec(`CREATE FUNCTION delay_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
	      BEGIN PERFORM pg_sleep(0.02); RETURN NEW; END $$;
	      CREATE TRIGGER delay_delivery BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION delay_delivery();`)
	if m := take(device, now); m == nil || m.CommandID != next {
		t.Fatal("kutishda eskirgan xabar navbatni to'sdi")
	}
	var unchanged bool
	if err := db.QueryRowContext(ctx, `SELECT t.status='pending' AND t.sent_at IS NULL AND
	       NOT EXISTS (SELECT 1 FROM events WHERE data->>'commandId'=$1::text)
	       FROM command_targets t WHERE t.command_id=$1::uuid`, short).Scan(&unchanged); err != nil || !unchanged {
		t.Fatalf("muddati tugagan xabar o'zgardi: %v", err)
	}

}
