package receipts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/lib/pq"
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
	now := time.Now().UTC().Truncate(time.Millisecond)
	const teacher = "00000000-0000-4000-8000-000000000007"
	exec("INSERT INTO organizations (id,name) VALUES ($1,'fixture')", device.OrganizationID)
	exec("INSERT INTO sites (id,organization_id,name) VALUES ($1,$2,'site')", device.SiteID, device.OrganizationID)
	exec("INSERT INTO rooms (id,organization_id,site_id,name) VALUES ($1,$2,$3,'room'),($4,$2,$3,'other')", room, device.OrganizationID, device.SiteID, other)
	exec("INSERT INTO users (id,organization_id,username,display_name,password_hash) VALUES ($1,$2,'t','teacher','fixture')", teacher, device.OrganizationID)
	exec("INSERT INTO devices (id,organization_id,site_id,room_id,key_fingerprint,hostname,public_key) VALUES ($1,$2,$3,$4,$5,'device','fixture')", device.ID, device.OrganizationID, device.SiteID, room, device.KeyFingerprint)
	gateway := testGateway(t, db)
	session := testClaim(t, db, gateway, device)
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
	add("message.show", `{"text":"expired"}`, "pending", now)
	add("message.show", `{"text":"done"}`, "acknowledged", expiry)
	add("overlay.unlock", `{}`, "succeeded", expiry)
	// Long-poll kabi har tur va saqlangan payload (B01 prototipi faqat message.show ni tashirdi).
	body := "Diqqat <&> " + strings.Repeat("😀", 250)
	first, sequence := add("overlay.lock", `{"message":"`+body+`"}`, "pending", expiry)
	last, _ := add("message.show", `{"text":"next"}`, "pending", expiry)
	take := func(principal deviceauth.Device, at time.Time) *DeviceCommand {
		t.Helper()
		s := session
		s.Device = principal
		m, err := s.TakeMessage(ctx, db, at)
		if err != nil && !errors.Is(err, ErrSessionLost) {
			t.Fatal(err)
		}
		return m
	}
	// Outbox yozilmasa status ham, avval yozilgan event ham saqlanmasligi kerak.
	exec("ALTER TABLE outbox ADD CONSTRAINT unavailable CHECK (false)")
	if m, err := session.TakeMessage(ctx, db, now); err == nil || m != nil {
		t.Fatal("outbox xatosida yetkazildi")
	}
	exec("ALTER TABLE outbox DROP CONSTRAINT unavailable")

	type result struct {
		m   *DeviceCommand
		err error
	}
	results := make(chan result, 8)
	for range cap(results) {
		go func() {
			m, err := session.TakeMessage(ctx, db, now)
			results <- result{m, err}
		}()
	}
	for range cap(results) {
		r := <-results
		if r.err != nil || r.m == nil || r.m.CommandID != first || !time.Time(r.m.ExpiresAt).Equal(expiry) {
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
		"issuedAt": now.Format("2006-01-02T15:04:05.000Z"), "expiresAt": expiry.Format("2006-01-02T15:04:05.000Z"),
		"type": "overlay.lock", "payload": map[string]any{"message": body},
	}
	if !reflect.DeepEqual(wire, want) {
		t.Fatalf("v1 javobi mos kelmadi: %v", wire)
	}

	// TakeMessage commitidan keyingi bekor qilishni ham haqiqiy socket yozuvi oldida ko‘ramiz.
	checkWrite := func(allowed bool) {
		t.Helper()
		called := false
		ok, err := session.WriteCurrent(ctx, db, replay, func() error { called = true; return nil })
		if err != nil || ok != allowed || called != allowed {
			t.Fatalf("yakuniy yozuv: %t/%t, kutilgan %t: %v", ok, called, allowed, err)
		}
	}
	checkWrite(true)
	t.Run("yozuv tugaguncha nishon qulflanadi", func(t *testing.T) {
		writeCtx, stop := context.WithCancel(ctx)
		defer stop()
		ok, err := session.WriteCurrent(writeCtx, db, replay, func() error {
			stop()
			// WSS konteksti uzilsa ham kadr yozuvidan oldin bekor qilish commit bo‘la olmaydi.
			_, err := db.ExecContext(ctx, "SELECT 1 FROM command_targets WHERE command_id=$1 FOR UPDATE NOWAIT", first)
			var lockErr *pq.Error
			if !errors.As(err, &lockErr) || lockErr.Code != "55P03" {
				t.Fatalf("kadr yozilayotgandagi nishon qulfi: %v", err)
			}
			return nil
		})
		if !ok || err != nil {
			t.Fatalf("yozuv tugamadi: %v", err)
		}
	})
	for _, status := range []string{"acknowledged", "cancelled"} {
		exec("UPDATE command_targets SET status=$1 WHERE command_id=$2", status, first)
		checkWrite(false)
	}
	exec("UPDATE command_targets SET status='sent' WHERE command_id=$1", first)
	// Yopilgan darsdan faqat message.show (qayta yuklash ogohlantirishi) boradi.
	exec("UPDATE lessons SET status='ended', ended_at=$1, end_reason='teacher'", now)
	checkWrite(false)
	exec("UPDATE lessons SET status='active', ended_at=NULL, end_reason=NULL")
	// A’zolik nishon holatida: darsdan chiqqan qurilmaning nishonlari bekor qilinadi (Nest #take kabi alohida tekshirilmaydi).
	exec("UPDATE lesson_devices SET released_at=$1", now)
	checkWrite(true)
	exec("UPDATE lesson_devices SET released_at=NULL")
	exec(`UPDATE commands SET payload='{"message":"changed"}' WHERE id=$1`, first)
	checkWrite(false)
	exec("UPDATE commands SET payload=jsonb_build_object('message',$1::text) WHERE id=$2", body, first)
	checkWrite(true)

	// Allaqachon sent bo'lsa ham doira va enrollment har safar bazadan tekshiriladi.
	for _, tc := range []struct {
		table, column     string
		changed, original any
	}{
		{"devices", "retired_at", now, nil},
		{"devices", "key_fingerprint", "new-key", device.KeyFingerprint},
	} {
		update := "UPDATE " + tc.table + " SET " + tc.column + "=$1"
		exec(update, tc.changed)
		if take(device, now) != nil {
			t.Fatalf("doira buzildi: %s.%s", tc.table, tc.column)
		}
		if tc.column == "key_fingerprint" {
			rotated := device
			rotated.KeyFingerprint = "new-key"
			session = testClaim(t, db, gateway, rotated)
			if m := take(rotated, now); m == nil || m.CommandID != first {
				t.Fatal("yangi kalit uchun qayta yetkazilmadi")
			}
		}
		exec(update, tc.original)
		if tc.column == "key_fingerprint" {
			session = testClaim(t, db, gateway, device)
		}
	}
	// Yetkazish Nest #take kabi faqat nishon holatiga qaraydi: xona yoki a’zolik o‘zgarishi nishonni bekor qiladi
	// (devices.service #leaveLesson). Bu yerdagi «ko‘chgan, lekin bekor qilinmagan» holat buyruq berishdan endi kelib
	// chiqmaydi: Issue a’zolikni FOR NO KEY UPDATE bilan qulflaydi, ko‘chirish uni kutadi va keyin yangi nishonlarni ham bekor qiladi
	// (go-commands.e2e.ts dagi poyga sinovlari). Sinov holat tekshiruvi qaysi ustunlarga tayanishini qayd etadi.
	exec("UPDATE devices SET room_id=$1", other)
	exec("UPDATE lesson_devices SET released_at=$1", now)
	if m := take(device, now); m == nil || m.CommandID != first {
		t.Fatal("bekor qilinmagan nishon yetkazilmadi")
	}
	exec("UPDATE devices SET room_id=$1", room)
	exec("UPDATE lesson_devices SET released_at=NULL")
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
	// Yopilgan dars: faqat message.show (qayta yuklash ogohlantirishi) navbat boshiga chiqadi.
	exec("UPDATE lessons SET status='ended', ended_at=$1, end_reason='teacher'", now)
	if m := take(device, now); m == nil || m.CommandID != last {
		t.Fatal("yopilgan darsda overlay buyrug‘i o‘tkazib yuborilmadi yoki ogohlantirish kelmadi")
	}
	exec("UPDATE lessons SET status='active', ended_at=NULL, end_reason=NULL")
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

	exec("UPDATE command_targets SET status='acknowledged' WHERE command_id=$1", next)
	// 60 soniyadan beri natijasiz tasdiqlangan file.deliver qayta beriladi va keyingi daqiqagacha jim turadi.
	file, _ := add("file.deliver", `{"fileId":"f","name":"a.pdf"}`, "acknowledged", expiry)
	exec("UPDATE command_targets SET updated_at=$1 WHERE command_id=$2", now.Add(-61*time.Second), file)
	redelivered := take(device, now)
	if redelivered == nil || redelivered.CommandID != file || !redelivered.Redelivery() {
		t.Fatalf("file.deliver qayta berilmadi: %+v", redelivered)
	}
	if ok, err := session.WriteCurrent(ctx, db, redelivered, func() error { return nil }); !ok || err != nil {
		t.Fatalf("qayta berilgan kadr yozilmadi: %v", err)
	}
	if m := take(device, now); m != nil {
		t.Fatalf("qayta berilgan yetkazish jim turmadi: %s", m.CommandID)
	}
	blocked, _ := add("message.show", `{"text":"kutayotgan xabar"}`, "pending", expiry)
	t.Run("qulf kutilayotganda shlyuz uzildi", func(t *testing.T) {
		checkBlockedDelivery(t, ctx, db, session, blocked, now.Add(time.Second))
	})
}

func checkBlockedDelivery(t *testing.T, ctx context.Context, db *sql.DB, s MessageSession, command string, at time.Time) {
	t.Helper()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var pid, outbox int
	if err := tx.QueryRowContext(ctx, `SELECT pg_backend_pid(), (SELECT count(*) FROM outbox)
		FROM command_targets WHERE command_id=$1 FOR UPDATE`, command).Scan(&pid, &outbox); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := s.TakeMessage(ctx, db, at)
		done <- err
	}()
	// Avval TakeMessage egani tekshirib nishon qulfida kutganini PG orqali tasdiqlaymiz.
	for {
		var waiting bool
		if err := db.QueryRowContext(ctx, `SELECT EXISTS (
			SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
		)`, pid).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("nishon qulfini kutmadi: %v", err)
		case <-time.After(5 * time.Millisecond):
		}
	}
	terminateTestGateway(t, db, s.GatewayID)
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrSessionLost) {
		t.Fatalf("uzilgan shlyuzdagi yetkazish: %v", err)
	}
	var unchanged bool
	if err := db.QueryRowContext(ctx, `SELECT status='pending' AND sent_at IS NULL
		AND NOT EXISTS (SELECT FROM events WHERE data->>'commandId'=$1::text)
		AND (SELECT count(*) FROM outbox)=$2 FROM command_targets WHERE command_id=$1::uuid`,
		command, outbox).Scan(&unchanged); err != nil || !unchanged {
		t.Fatalf("uzilgan shlyuz nishon yoki hodisani o‘zgartirdi: %v", err)
	}
}
