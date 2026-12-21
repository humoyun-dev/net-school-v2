package receipts

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/lib/pq"
)

// Har bir sinov o'z bazasini yaratadi va haqiqiy API migratsiyalarini shu bo'sh bazaga qo'llaydi.
func receiptTestDB(t *testing.T) *sql.DB {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("ajratilgan PostgreSQL uchun TEST_DATABASE_URL kerak")
	}
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		t.Fatal("sinov PostgreSQL URL manzilini talab qiladi")
	}
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	name := "ns_receipts_" + rand.Text()
	execReceiptSQL(t, admin, "CREATE DATABASE "+pq.QuoteIdentifier(name))
	t.Cleanup(func() { execReceiptSQL(t, admin, "DROP DATABASE "+pq.QuoteIdentifier(name)) })
	u.Path = "/" + name
	db, err := sql.Open("postgres", u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	files, err := filepath.Glob("../../api/drizzle/[0-9]*.sql")
	if err != nil || len(files) == 0 {
		t.Fatal("API migratsiyalari topilmadi")
	}
	for _, file := range files {
		body, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = db.Exec(string(body)); err != nil {
			t.Fatalf("%s: %v", filepath.Base(file), err)
		}
	}
	return db
}

func execReceiptSQL(t *testing.T, db *sql.DB, q string, args ...any) {
	t.Helper()
	if _, err := db.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

type receiptTestKey struct {
	private     ed25519.PrivateKey
	der         []byte
	fingerprint string
}

func newReceiptTestKey(t *testing.T) receiptTestKey {
	t.Helper()
	pub, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return receiptTestKey{private, der, fmt.Sprintf("%x", sha256.Sum256(der))}
}

// Tasdiq yozish uchun qurilma ma'lumotlarini haqiqiy Verify natijasidan olamiz.
func (k receiptTestKey) verify(t *testing.T, ctx context.Context, db *sql.DB, id, command string, at time.Time) deviceauth.Device {
	t.Helper()
	body := []byte(`{"status":"succeeded"}`)
	r := httptest.NewRequest("POST", "/api/v1/device/commands/"+command+"/receipt", bytes.NewReader(body))
	ts := strconv.FormatInt(at.UnixMilli(), 10)
	data := fmt.Sprintf("NSDEV1\nPOST\n%s\n%s\n%x", r.RequestURI, ts, sha256.Sum256(body))
	r.Header.Set("X-Ns-Device-Id", id)
	r.Header.Set("X-Ns-Timestamp", ts)
	r.Header.Set("X-Ns-Signature", base64.RawURLEncoding.EncodeToString(ed25519.Sign(k.private, []byte(data))))
	device, err := deviceauth.Verify(ctx, db, r, body, at)
	if err != nil || device.KeyFingerprint != k.fingerprint {
		t.Fatalf("qurilma kaliti tasdiqlanmadi: %v", err)
	}
	return device
}

func TestReceiptPostgres(t *testing.T) {
	db := receiptTestDB(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	value := func(t *testing.T, q string, args ...any) string {
		t.Helper()
		var v string
		if err := db.QueryRowContext(ctx, q, args...).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	org := value(t, "INSERT INTO organizations (name) VALUES ('org') RETURNING id")
	site := value(t, "INSERT INTO sites (organization_id,name) VALUES ($1,'site') RETURNING id", org)
	room := value(t, "INSERT INTO rooms (organization_id,site_id,name) VALUES ($1,$2,'room') RETURNING id", org, site)
	teacher := value(t, "INSERT INTO users (organization_id,username,display_name,password_hash) VALUES ($1,'teacher','teacher','fixture') RETURNING id", org)
	lesson := value(t, "INSERT INTO lessons (organization_id,site_id,room_id,teacher_user_id,started_at,scheduled_end_at) VALUES ($1,$2,$3,$4,now(),now()+interval '1 hour') RETURNING id", org, site, room, teacher)
	key := newReceiptTestKey(t)
	deviceID := value(t, "INSERT INTO devices (organization_id,site_id,hostname,public_key,key_fingerprint) VALUES ($1,$2,'fixture',$3,$4) RETURNING id", org, site, key.der, key.fingerprint)
	at := time.UnixMilli(1_800_000_000_000).UTC()
	command := value(t, `INSERT INTO commands (organization_id,site_id,lesson_id,issued_by,type,payload,issued_at,expires_at)
		VALUES ($1,$2,$3,$4,'message.show','{"text":"Salom"}',$5,$5::timestamptz+interval '10 seconds') RETURNING id`, org, site, lesson, teacher, at)
	dev := key.verify(t, ctx, db, deviceID, command, at)
	execReceiptSQL(t, db, `INSERT INTO command_targets (command_id,device_id,organization_id,status,updated_at)
		VALUES ($1,$2,$3,'pending',$4)`, command, dev.ID, org, at)
	reset := func(t *testing.T) {
		execReceiptSQL(t, db, "TRUNCATE command_receipts,events,outbox RESTART IDENTITY")
		execReceiptSQL(t, db, "UPDATE command_targets SET status='pending',reason=NULL,acknowledged_at=NULL,finished_at=NULL,sent_at=NULL,updated_at=$1", at)
	}
	assertEffects := func(t *testing.T, n int) {
		t.Helper()
		var receipts, events, outbox int
		err := db.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM command_receipts),(SELECT count(*) FROM events),(SELECT count(*) FROM outbox)`).Scan(&receipts, &events, &outbox)
		if err != nil || receipts != n || events != n || outbox != n {
			t.Fatalf("qatorlar: %d/%d/%d, kutilgan %d, xato %v", receipts, events, outbox, n, err)
		}
	}
	apply := func(in Input) error { return Apply(ctx, db, dev, command, in, at.Add(time.Second)) }
	ack := Input{Status: "acknowledged"}
	success := Input{Status: "succeeded"}
	fail := Input{"failed", "permission_required"}

	t.Run("lifecycle", func(t *testing.T) {
		if err := apply(ack); err != nil {
			t.Fatal(err)
		}
		if err := apply(ack); err != nil {
			t.Fatal(err)
		}
		assertEffects(t, 1)
		stop := at.Add(time.Minute)
		if err := Apply(ctx, db, dev, strings.ToUpper(command), fail, stop); err != nil {
			t.Fatal(err)
		}
		if err := apply(Input{"failed", "error"}); err != nil {
			t.Fatal(err)
		}
		assertReceiptConflict(t, apply(success), "Target is already failed")
		assertEffects(t, 2)
		var valid bool
		err := db.QueryRowContext(ctx, `SELECT
			EXISTS (SELECT 1 FROM command_targets WHERE command_id=$1 AND device_id=$2 AND status='failed' AND reason='permission_required'
			        AND sent_at IS NULL AND acknowledged_at=$3 AND finished_at=$4 AND updated_at=$4)
			AND EXISTS (SELECT 1 FROM command_receipts WHERE command_id=$1 AND device_id=$2 AND status='acknowledged' AND reason IS NULL AND received_at=$3)
			AND EXISTS (SELECT 1 FROM command_receipts WHERE command_id=$1 AND device_id=$2 AND status='failed' AND reason='permission_required' AND received_at=$4)
			AND (SELECT array_agg(data->>'status' ORDER BY seq) FROM events) = ARRAY['acknowledged','failed']
			AND (SELECT count(*) FROM events WHERE organization_id=$5 AND site_id=$6 AND room_id=$7 AND lesson_id=$8
			     AND type='command.target_updated' AND data=jsonb_build_object('commandId',$1::uuid,'deviceId',$2::uuid,'status',data->>'status')
			     AND at=CASE data->>'status' WHEN 'failed' THEN $4::timestamptz ELSE $3::timestamptz END)=2
			AND (SELECT count(*) FROM outbox WHERE organization_id=$5 AND topic='notify.rooms' AND attempts=0 AND processed_at IS NULL
			     AND payload=jsonb_build_object('roomIds',jsonb_build_array($7::uuid)) AND created_at=next_attempt_at AND created_at IN ($3,$4))=2`,
			command, dev.ID, at.Add(time.Second), stop, org, site, room, lesson).Scan(&valid)
		if err != nil || !valid {
			t.Fatalf("saqlangan qiymatlar v1 ga mos emas: %v", err)
		}
	})

	t.Run("sent-to-success", func(t *testing.T) {
		reset(t)
		execReceiptSQL(t, db, "UPDATE command_targets SET status='sent',sent_at=$1", at)
		finished := at.Add(time.Minute)
		if err := Apply(ctx, db, dev, command, success, finished.Add(700*time.Microsecond)); err != nil {
			t.Fatal(err)
		}
		if err := apply(success); err != nil {
			t.Fatal(err)
		}
		assertEffects(t, 1)
		var ok bool
		err := db.QueryRowContext(ctx, `SELECT status='succeeded' AND reason IS NULL AND sent_at=$1 AND acknowledged_at IS NULL
			AND finished_at=$2 AND updated_at=$2 FROM command_targets`, at, finished).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("yakuniy holat yoki vaqtlar xato: %v", err)
		}
	})

	t.Run("scope", func(t *testing.T) {
		reset(t)
		wrongID, wrongOrg, wrongSite, missingKey := dev, dev, dev, dev
		wrongID.ID, wrongOrg.OrganizationID, wrongSite.SiteID, missingKey.KeyFingerprint = room, room, room, ""
		for _, d := range []deviceauth.Device{wrongID, wrongOrg, wrongSite, missingKey} {
			assertReceiptConflict(t, Apply(ctx, db, d, command, success, at), "Unknown command target")
		}
		assertReceiptConflict(t, Apply(ctx, db, dev, room, success, at), "Unknown command target")
		for _, kind := range []string{"overlay.lock", "overlay.unlock", "file.deliver"} {
			execReceiptSQL(t, db, "UPDATE commands SET type=$1", kind)
			assertReceiptConflict(t, apply(success), "Unknown command target")
		}
		execReceiptSQL(t, db, "UPDATE commands SET type='message.show'")
		assertEffects(t, 0)
		if value(t, "SELECT status FROM command_targets") != "pending" {
			t.Fatal("begona tasdiq nishonni o'zgartirdi")
		}
	})

	for _, reject := range []struct{ table, check string }{
		{"command_receipts", "status <> 'succeeded'"},
		{"outbox", "topic <> 'notify.rooms'"},
	} {
		t.Run(reject.table+"-rollback", func(t *testing.T) {
			reset(t)
			execReceiptSQL(t, db, "ALTER TABLE "+reject.table+" ADD CONSTRAINT reject_write CHECK ("+reject.check+")")
			t.Cleanup(func() { execReceiptSQL(t, db, "ALTER TABLE "+reject.table+" DROP CONSTRAINT reject_write") })
			var pgErr *pq.Error
			if err := apply(success); !errors.As(err, &pgErr) || pgErr.Constraint != "reject_write" {
				t.Fatalf("yozish cheklovi: %v", err)
			}
			assertEffects(t, 0)
			if value(t, "SELECT status FROM command_targets") != "pending" {
				t.Fatal("tranzaksiya to'liq qaytmadi")
			}
		})
	}

	rotated := newReceiptTestKey(t)
	otherSite := value(t, "INSERT INTO sites (organization_id,name) VALUES ($1,'second site') RETURNING id", org)
	for _, change := range []struct {
		name  string
		query string
		args  []any
	}{
		{"rotate", "UPDATE devices SET public_key=$2,key_fingerprint=$3,last_signed_ts=NULL WHERE id=$1", []any{dev.ID, rotated.der, rotated.fingerprint}},
		{"retire", "UPDATE devices SET retired_at=$2 WHERE id=$1", []any{dev.ID, at}},
		{"change-site", "UPDATE devices SET site_id=$2 WHERE id=$1", []any{dev.ID, otherSite}},
	} {
		restore := func(t *testing.T) {
			t.Cleanup(func() {
				execReceiptSQL(t, db, "UPDATE devices SET public_key=$2,key_fingerprint=$3,retired_at=NULL,site_id=$4 WHERE id=$1", dev.ID, key.der, key.fingerprint, site)
			})
		}
		t.Run(change.name+"/device-first", func(t *testing.T) {
			reset(t)
			restore(t)
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			if _, err := tx.ExecContext(ctx, change.query, change.args...); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- apply(success) }()
			awaitReceiptLock(t, ctx, db, "transactionid")
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			assertReceiptConflict(t, <-done, "Unknown command target")
			assertEffects(t, 0)
			if value(t, "SELECT status FROM command_targets") != "pending" {
				t.Fatal("eski qurilma tasdig'i saqlandi")
			}
			if change.name == "rotate" {
				fresh := rotated.verify(t, ctx, db, dev.ID, command, at.Add(time.Second))
				if err := Apply(ctx, db, fresh, command, success, at.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
				assertEffects(t, 1)
			}
		})

		t.Run(change.name+"/receipt-first", func(t *testing.T) {
			reset(t)
			restore(t)
			barrier, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer barrier.Rollback()
			if _, err := barrier.ExecContext(ctx, "SELECT pg_advisory_xact_lock(7310001,hashtext($1))", room); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- apply(success) }()
			awaitReceiptLock(t, ctx, db, "advisory")
			assertEffects(t, 0)
			if value(t, "SELECT is_called::text FROM events_seq_seq") != "false" || value(t, "SELECT status FROM command_targets") != "pending" {
				t.Fatal("xona qulfidan oldin seq olindi yoki commit'dan oldin holat ko'rindi")
			}
			// Apply qurilma qatorini qulflagan, lekin xona voqeasi uchun hali kutyapti.
			updated := make(chan error, 1)
			go func() { _, err := db.ExecContext(ctx, change.query, change.args...); updated <- err }()
			awaitReceiptLock(t, ctx, db, "transactionid")
			if err := barrier.Rollback(); err != nil {
				t.Fatal(err)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if err := <-updated; err != nil {
				t.Fatal(err)
			}
			assertReceiptConflict(t, apply(success), "Unknown command target")
			assertEffects(t, 1)
			if value(t, "SELECT status FROM command_targets") != "succeeded" {
				t.Fatal("tasdiq saqlanmadi")
			}
		})
	}

	t.Run("expiry-race", func(t *testing.T) {
		reset(t)
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if _, err := tx.ExecContext(ctx, "UPDATE command_targets SET status='expired'"); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- apply(success) }()
		awaitReceiptLock(t, ctx, db, "transactionid")
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		assertReceiptConflict(t, <-done, "Target changed concurrently")
		assertReceiptConflict(t, apply(success), "Target is already expired")
		assertEffects(t, 0)
	})

	t.Run("competing-receipts", func(t *testing.T) {
		reset(t)
		const clients = 12
		start := make(chan struct{})
		done := make(chan error, clients)
		for i := range clients {
			in := success
			if i%2 == 1 {
				in = fail
			}
			go func() { <-start; done <- apply(in) }()
		}
		close(start)
		for range clients {
			if err := <-done; err != nil && !errors.Is(err, ErrConflict) {
				t.Fatal(err)
			}
		}
		status := value(t, "SELECT status FROM command_targets")
		switch status {
		case "succeeded":
			if err := apply(success); err != nil {
				t.Fatal(err)
			}
		case "failed":
			if err := apply(fail); err != nil {
				t.Fatal(err)
			}
		default:
			t.Fatalf("kutilmagan yakun: %s", status)
		}
		assertEffects(t, 1)
		if value(t, "SELECT status FROM command_receipts") != status || value(t, "SELECT data->>'status' FROM events") != status {
			t.Fatal("tasdiq va voqea g'olib nishonga mos emas")
		}
	})
}

// Vaqtga taxmin qilmaymiz: ikkinchi sessiya kerakli PostgreSQL lock'ida haqiqatan kutishi shart.
func awaitReceiptLock(t *testing.T, ctx context.Context, db *sql.DB, event string) {
	t.Helper()
	wait, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	for {
		var blocked bool
		err := db.QueryRowContext(wait, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
			AND wait_event_type='Lock' AND wait_event=$1)`, event).Scan(&blocked)
		if err != nil {
			t.Fatal(err)
		}
		if blocked {
			return
		}
		select {
		case <-wait.Done():
			t.Fatal("kutilgan lock olinmadi")
		case <-time.After(5 * time.Millisecond):
		}
	}
}
