package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"testing"
	"time"
)

type countedPoll struct {
	*sql.Conn
	queries int
}

func (p *countedPoll) QueryContext(ctx context.Context, q string, args ...any) (*sql.Rows, error) {
	p.queries++
	return p.Conn.QueryContext(ctx, q, args...)
}

func TestReconcileIdleAndCandidates(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("Alohida PostgreSQL sinov bazasi kerak.")
	}
	db, err := sql.Open("postgres", url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	poll := &countedPoll{Conn: conn}
	channels := messageChannels{devices: make(map[string]map[chan struct{}]string)}
	if err := channels.reconcile(ctx, poll); err != nil || poll.queries != 0 {
		t.Fatalf("Obunasiz shlyuz: %d so‘rov, %v", poll.queries, err)
	}

	// Shu bitta ulanishda vaqtinchalik jadvallar haqiqiy PG so‘rovini sinaydi.
	_, err = conn.ExecContext(ctx, `
		CREATE TEMP TABLE devices AS SELECT
			('00000000-0000-0000-0000-' || lpad(i::text,12,'0'))::uuid AS id, i,
			1 AS organization_id, 2 AS site_id, 'test'::text AS key_fingerprint, NULL::timestamptz AS retired_at
			FROM generate_series(1,3000) i;
		CREATE TEMP TABLE ns_message_sessions AS SELECT id AS device_id, id AS session_id, organization_id,
			site_id, key_fingerprint FROM devices;
		CREATE TEMP TABLE command_targets (command_id int, device_id uuid, status text);
		CREATE TEMP TABLE commands (id int, type text, issued_at timestamptz, expires_at timestamptz, payload jsonb);`)
	if err != nil {
		t.Fatal(err)
	}
	const size = 3000
	subs := make([]chan struct{}, size+1)
	id := func(i int) string { return fmt.Sprintf("00000000-0000-0000-0000-%012d", i) }
	for i := 1; i <= size; i++ {
		subs[i] = make(chan struct{}, 1)
		channels.subscribe(id(i), id(i), subs[i])
	}
	if err := channels.reconcile(ctx, poll); err != nil || poll.queries != 3 {
		t.Fatalf("3000 bo‘sh obuna: %d so‘rov, %v", poll.queries, err)
	}
	for i := 1; i <= size; i++ {
		if len(subs[i]) != 0 {
			t.Fatalf("Bo‘sh obuna uyg‘ondi: %d", i)
		}
	}

	_, err = conn.ExecContext(ctx, `
		DELETE FROM ns_message_sessions WHERE device_id=(SELECT id FROM devices WHERE i=1);
		UPDATE ns_message_sessions SET session_id='ffffffff-ffff-ffff-ffff-ffffffffffff'
			WHERE device_id=(SELECT id FROM devices WHERE i=2);
		UPDATE devices SET key_fingerprint='other' WHERE i=3;
		UPDATE devices SET retired_at=now() WHERE i=4;
		INSERT INTO commands SELECT i, CASE WHEN i=9 THEN 'overlay.lock' ELSE 'message.show' END,
			CASE WHEN i=10 THEN now()+interval '1 hour' ELSE now()-interval '1 hour' END,
			CASE WHEN i=7 THEN now() ELSE now()+interval '2 hours' END,
			CASE WHEN i=11 THEN '{}' ELSE '{"text":"Salom"}' END::jsonb FROM generate_series(5,11) i;
		INSERT INTO command_targets SELECT i,id,CASE i WHEN 6 THEN 'sent' WHEN 8 THEN 'succeeded' ELSE 'pending' END
			FROM devices WHERE i BETWEEN 5 AND 11;`)
	if err != nil {
		t.Fatal(err)
	}
	replacement := make(chan struct{}, 1)
	channels.subscribe(id(2), "ffffffff-ffff-ffff-ffff-ffffffffffff", replacement)
	if _, err := conn.ExecContext(ctx, "ALTER TABLE pg_temp.command_targets RENAME status TO unavailable_status"); err != nil {
		t.Fatal(err)
	}
	if err := channels.reconcile(ctx, poll); err == nil {
		t.Fatal("Ustun yo‘q bo‘lsa, so‘rov xato qaytarishi kerak.")
	}
	for i := 1; i <= size; i++ {
		if len(subs[i]) != 0 {
			t.Fatalf("So‘rov xatosida obuna uyg‘ondi: %d", i)
		}
	}
	if _, err := conn.ExecContext(ctx, "ALTER TABLE pg_temp.command_targets RENAME unavailable_status TO status"); err != nil {
		t.Fatal(err)
	}
	if err := channels.reconcile(ctx, poll); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= size; i++ {
		if (len(subs[i]) != 0) != (i <= 6) {
			t.Fatalf("Noto‘g‘ri uyg‘otish: obuna %d, ishoralar %d", i, len(subs[i]))
		}
	}
	if len(replacement) != 0 {
		t.Fatal("Eskirgan sessiya o‘rniga yangi obuna uyg‘ondi.")
	}
}
