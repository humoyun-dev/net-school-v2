package workers

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/lib/pq"
)

type outboxFixture struct {
	t   *testing.T
	db  *sql.DB
	org string
	now time.Time
}

func newOutboxFixture(t *testing.T) *outboxFixture {
	db := testdb.New(t)
	org, _ := testdb.OrgUser(t, db)
	return &outboxFixture{t, db, org, time.Now().UTC().Truncate(time.Millisecond)}
}

func (f *outboxFixture) enqueue(topic, payload string) int64 {
	f.t.Helper()
	var id int64
	if err := f.db.QueryRow(`INSERT INTO outbox (organization_id, topic, payload, created_at, next_attempt_at)
		VALUES ($1, $2, $3::jsonb, $4, $4) RETURNING id`, f.org, topic, payload, f.now).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

type outboxState struct {
	attempts  int
	processed bool
	next      time.Time
	lastError sql.NullString
}

func (f *outboxFixture) row(id int64) outboxState {
	f.t.Helper()
	var s outboxState
	var processed sql.NullTime
	if err := f.db.QueryRow(`SELECT attempts, processed_at, next_attempt_at, last_error FROM outbox WHERE id = $1`, id).
		Scan(&s.attempts, &processed, &s.next, &s.lastError); err != nil {
		f.t.Fatal(err)
	}
	s.processed = processed.Valid
	return s
}

// notify.* qatorlari barcha nusxalarga PostgreSQL ishorasi bilan tarqaladi; parallel tick’lar har qatorni bir marta bajaradi.
func TestOutboxNotifiesOnce(t *testing.T) {
	f := newOutboxFixture(t)
	l := pq.NewListener(testdb.URL(t, f.db), time.Second, time.Second, nil)
	t.Cleanup(func() { l.Close() })
	for _, channel := range []string{DevicesChannel, RoomsChannel} {
		if err := l.Listen(channel); err != nil {
			t.Fatal(err)
		}
	}
	var ids []int64
	var want []string
	for i := range 40 {
		device, room := fmt.Sprintf("d%d", i), fmt.Sprintf("r%d", i)
		ids = append(ids, f.enqueue("notify.devices", `{"deviceIds":["`+device+`"]}`), f.enqueue("notify.rooms", `{"roomIds":["`+room+`"]}`))
		want = append(want, DevicesChannel+":"+device, RoomsChannel+":"+room)
	}
	media := f.enqueue("media.close", `{"roomName":"x"}`)
	revoke := f.enqueue("remote.revoke", `{"sessionId":"00000000-0000-4000-8000-000000000001"}`)
	f.enqueue("notify.devices", `{"deviceIds":[]}`)
	o := NewOutbox(f.db)
	var wg sync.WaitGroup
	var processed atomic.Int32
	for range 3 {
		wg.Go(func() {
			n, err := o.Tick(t.Context(), f.now)
			if err != nil {
				t.Error(err)
			}
			processed.Add(int32(n))
		})
	}
	wg.Wait()
	if processed.Load() != int32(len(ids)+1) {
		t.Fatalf("bajarildi %d, kutilgan %d", processed.Load(), len(ids)+1)
	}
	for _, id := range ids {
		if s := f.row(id); s.attempts != 1 || !s.processed {
			t.Fatalf("qator %d: %+v", id, s)
		}
	}
	// Go bajarmaydigan mavzular olinmaydi: urinish sarflanmaydi va parked bo‘lmaydi.
	for _, id := range []int64{media, revoke} {
		if s := f.row(id); s.attempts != 0 || s.processed {
			t.Fatalf("begona mavzu olindi: %+v", s)
		}
	}
	var got []string
	timeout := time.After(5 * time.Second)
	for len(got) < len(want) {
		select {
		case n := <-l.Notify:
			if n != nil {
				got = append(got, n.Channel+":"+n.Extra)
			}
		case <-timeout:
			t.Fatalf("ishoralar yetmadi: %d/%d", len(got), len(want))
		}
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("ishoralar: %v", got)
	}
	select {
	case n := <-l.Notify:
		t.Fatalf("ortiqcha ishora: %+v", n)
	case <-time.After(200 * time.Millisecond):
	}
}

// Xato qayta urinish bilan (1 s, 2 s, ... ≤ 60 s), 10 urinishdan keyin to‘xtaydi; kechikkan xato yangi claim’ni qisqartirmaydi.
func TestOutboxBackoffParkingAndLease(t *testing.T) {
	f := newOutboxFixture(t)
	o := NewOutbox(f.db)
	boom := errors.New("boom")
	o.Handlers["test.fail"] = func(context.Context, Payload) error { return boom }
	id := f.enqueue("test.fail", `{}`)
	at := f.now
	for attempt := range OutboxMaxAttempts {
		if n, err := o.Tick(t.Context(), at); err != nil || n != 0 {
			t.Fatalf("urinish %d: %d %v", attempt, n, err)
		}
		s := f.row(id)
		backoff := min(maxBackoff, time.Second<<attempt)
		if s.attempts != attempt+1 || s.processed || !s.next.Equal(at.Add(backoff)) || s.lastError.String != "boom" {
			t.Fatalf("urinish %d: %+v", attempt, s)
		}
		at = s.next
	}
	// Parked: keyingi tick qatorni olmaydi.
	if n, err := o.Tick(t.Context(), at.Add(time.Hour)); err != nil || n != 0 || f.row(id).attempts != OutboxMaxAttempts {
		t.Fatalf("parked qator qayta olindi: %d %v", n, err)
	}

	// Claim lease tugagan (jarayon o‘lgan) qator qayta olinadi; eski claim’ning kechikkan xatosi yozilmaydi.
	late := f.enqueue("notify.rooms", `{"roomIds":["r"]}`)
	rows, err := o.claim(t.Context(), f.now, f.now.Add(claimLease))
	if err != nil || len(rows) != 1 || rows[0].id != late {
		t.Fatalf("claim: %+v %v", rows, err)
	}
	if n, err := o.Tick(t.Context(), f.now.Add(time.Second)); err != nil || n != 0 {
		t.Fatalf("lease ichida qayta olindi: %d %v", n, err)
	}
	newer := f.now.Add(claimLease + time.Second)
	reclaimed, err := o.claim(t.Context(), newer, newer.Add(claimLease))
	if err != nil || len(reclaimed) != 1 || reclaimed[0].attempts != 1 {
		t.Fatalf("lease’dan keyin: %+v %v", reclaimed, err)
	}
	o.Handlers["notify.rooms"] = func(context.Context, Payload) error { return boom }
	if ok, err := o.run(t.Context(), rows[0], f.now, f.now.Add(claimLease)); ok || err != nil {
		t.Fatalf("kechikkan xato: %v %v", ok, err)
	}
	if s := f.row(late); !s.next.Equal(newer.Add(claimLease)) || s.lastError.Valid {
		t.Fatalf("yangi claim qisqardi: %+v", s)
	}

	// Batch o‘rtasida lease tugasa qolgan qatorlar keyingi claim’ga qoladi.
	f.db.Exec(`UPDATE outbox SET processed_at = now()`)
	pending := f.enqueue("notify.rooms", `{"roomIds":["r2"]}`)
	o.Now = func() time.Time { return f.now.Add(2 * claimLease) }
	if n, err := o.Tick(t.Context(), f.now); err != nil || n != 0 || f.row(pending).processed {
		t.Fatalf("lease tugagach bajarildi: %d %v", n, err)
	}
}

// Bitta batch’da ko‘pi bilan 16 handler bir vaqtda; kick intervalni kutmasdan tick beradi.
func TestOutboxConcurrencyAndKick(t *testing.T) {
	f := newOutboxFixture(t)
	o := NewOutbox(f.db)
	var active, peak atomic.Int32
	o.Handlers["test.slow"] = func(context.Context, Payload) error {
		n := active.Add(1)
		defer active.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		time.Sleep(20 * time.Millisecond)
		return nil
	}
	for range 40 {
		f.enqueue("test.slow", `{}`)
	}
	if n, err := o.Tick(t.Context(), f.now); err != nil || n != 40 || peak.Load() != outboxConcurrency {
		t.Fatalf("bajarildi %d, eng ko‘p parallel %d, xato %v", n, peak.Load(), err)
	}

	var seen atomic.Int32
	o.Handlers["test.kick"] = func(context.Context, Payload) error { seen.Add(1); return nil }
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		run(ctx, f.db, "outbox-kick-"+time.Now().Format("150405.000000"), time.Hour, o.kick, func(ctx context.Context) error {
			_, err := o.Tick(ctx, time.Now().UTC().Truncate(time.Millisecond))
			return err
		})
	}()
	time.Sleep(200 * time.Millisecond) // birinchi tick (qulf olinganda) o‘tib bo‘ldi
	f.enqueue("test.kick", `{}`)
	o.Kick()
	deadline := time.Now().Add(3 * time.Second)
	for seen.Load() != 1 {
		if time.Now().After(deadline) {
			t.Fatal("kick tick bermadi")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
}
