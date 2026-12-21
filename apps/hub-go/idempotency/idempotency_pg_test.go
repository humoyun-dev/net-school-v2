package idempotency

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

func TestKeyOf(t *testing.T) {
	for value, want := range map[string]bool{
		"abcdefgh": true, "A_b-9" + "12345678901234567890": true, "short": false, "has space!": false, "": false,
		"abcdefgh, abcdefgh": false, // Express takroriy sarlavhalarni ", " bilan birlashtiradi
	} {
		h := http.Header{}
		if value != "" {
			h.Add("Idempotency-Key", value)
		}
		if _, ok := KeyOf(h); ok != want {
			t.Errorf("%q: %v", value, ok)
		}
	}
	h := http.Header{}
	h.Add("Idempotency-Key", "abcdefgh")
	h.Add("Idempotency-Key", "abcdefgh")
	if _, ok := KeyOf(h); ok {
		t.Error("takroriy sarlavha qabul qilindi")
	}
}

// Hash TS canonical() bilan bir xil: sha256(canonical JSON).
func TestCanonical(t *testing.T) {
	raw, err := os.ReadFile("../../../tests/migration/authorize-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Canonical []struct{ Input, SHA256 string }
	}
	if err := json.Unmarshal(raw, &v); err != nil || len(v.Canonical) == 0 {
		t.Fatal(err)
	}
	for _, tc := range v.Canonical {
		var request any
		if err := json.Unmarshal([]byte(tc.Input), &request); err != nil {
			t.Fatal(err)
		}
		if got, err := hashRequest(request); err != nil || got != tc.SHA256 {
			t.Errorf("%s: %s %v, kutilgan %s", tc.Input, got, err, tc.SHA256)
		}
	}
}

type body struct {
	Title string `json:"title"`
	N     int    `json:"n"`
}

func TestRunConcurrent(t *testing.T) {
	db := testdb.New(t)
	_, user := testdb.OrgUser(t, db)
	var calls atomic.Int32
	ready := make(chan struct{})
	work := func(tx *sql.Tx) (any, error) {
		calls.Add(1)
		time.Sleep(300 * time.Millisecond) // ikkinchi so‘rov kalit qatorida kutayotgan bo‘lsin
		return body{"dars", 7}, nil
	}
	type result struct {
		status int
		body   string
		err    error
	}
	results := make([]result, 2)
	var wg sync.WaitGroup
	for i := range results {
		wg.Go(func() {
			<-ready
			s, b, err := Run(t.Context(), db, user, "lesson.start", "key-12345678", map[string]any{"title": "dars"}, 201, work)
			results[i] = result{s, string(b), err}
		})
	}
	close(ready)
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("work %d marta chaqirildi", calls.Load())
	}
	// Nest’dagidek: g‘olib o‘z tanasini, ikkinchisi jsonb’dan o‘qilgan (kalitlari tartiblangan) nusxani oladi.
	bodies := []string{results[0].body, results[1].body}
	slices.Sort(bodies)
	if results[0].status != 201 || results[1].status != 201 || results[0].err != nil || results[1].err != nil ||
		bodies[0] != `{"n":7,"title":"dars"}` || bodies[1] != `{"title":"dars","n":7}` {
		t.Fatalf("javoblar: %+v", results)
	}

	// Boshqa tana ErrConflict; Replay saqlangan javobni beradi.
	_, _, err := Run(t.Context(), db, user, "lesson.start", "key-12345678", map[string]any{"title": "boshqa"}, 201, work)
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("xato %v", err)
	}
	if _, err := Replay(t.Context(), db, user, "lesson.start", "key-12345678", map[string]any{"title": "boshqa"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("Replay xatosi %v", err)
	}
	stored, err := Replay(t.Context(), db, user, "lesson.start", "key-12345678", map[string]any{"title": "dars"})
	if err != nil || stored == nil || stored.Status != 201 || string(stored.Body) != `{"n":7,"title":"dars"}` {
		t.Fatalf("Replay: %+v %v", stored, err)
	}
	if stored, err := Replay(t.Context(), db, user, "lesson.start", "other-key-1", nil); err != nil || stored != nil {
		t.Fatalf("noma’lum kalit: %+v %v", stored, err)
	}
	if calls.Load() != 1 {
		t.Fatalf("work %d marta chaqirildi", calls.Load())
	}
}

// Xato javob saqlanmaydi, muddati o‘tgan kalit qayta ishlatiladi.
func TestRunRollbackAndExpiry(t *testing.T) {
	db := testdb.New(t)
	_, user := testdb.OrgUser(t, db)
	boom := errors.New("boom")
	if _, _, err := Run(t.Context(), db, user, "s", "key-failing1", "x", 200, func(*sql.Tx) (any, error) { return nil, boom }); !errors.Is(err, boom) {
		t.Fatalf("xato %v", err)
	}
	if stored, err := Replay(t.Context(), db, user, "s", "key-failing1", "x"); err != nil || stored != nil {
		t.Fatalf("xato javob saqlandi: %+v %v", stored, err)
	}
	run := func(n int) (int, string) {
		s, b, err := Run(t.Context(), db, user, "s", "key-expiring", "x", 200, func(*sql.Tx) (any, error) { return body{"t", n}, nil })
		if err != nil {
			t.Fatal(err)
		}
		return s, string(b)
	}
	if _, b := run(1); b != `{"title":"t","n":1}` {
		t.Fatalf("birinchi javob: %s", b)
	}
	if _, b := run(2); b != `{"n":1,"title":"t"}` {
		t.Fatalf("takror javob: %s", b)
	}
	// 24 soat o‘tdi: Replay hech narsa topmaydi, Run qatorni almashtiradi.
	real := now
	t.Cleanup(func() { now = real })
	now = func() time.Time { return real().Add(TTL + time.Second) }
	if stored, err := Replay(context.Background(), db, user, "s", "key-expiring", "x"); err != nil || stored != nil {
		t.Fatalf("muddati o‘tgan kalit: %+v %v", stored, err)
	}
	if _, b := run(3); b != `{"title":"t","n":3}` {
		t.Fatalf("yangi ish: %s", b)
	}
}
