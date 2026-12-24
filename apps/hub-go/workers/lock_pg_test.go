package workers

import (
	"context"
	"crypto/rand"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

// Ikki Run bir nomda: tick’ni bir vaqtda faqat bittasi bajaradi; qulf ulanishi uzilsa ishchi qayta egallanadi.
func TestRunSingleHolder(t *testing.T) {
	db := testdb.New(t)
	name := "test-" + rand.Text()
	var active, peak, ticks atomic.Int32
	tick := func(context.Context) error {
		n := active.Add(1)
		defer active.Add(-1)
		for {
			p := peak.Load()
			if n <= p || peak.CompareAndSwap(p, n) {
				break
			}
		}
		ticks.Add(1)
		time.Sleep(3 * time.Millisecond)
		return nil
	}
	ctx, cancel := context.WithCancel(t.Context())
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() { Run(ctx, db, name, 10*time.Millisecond, tick) })
	}
	holder := func() (pid int) {
		t.Helper()
		err := db.QueryRowContext(t.Context(), `SELECT coalesce(min(pid), 0) FROM pg_locks WHERE locktype = 'advisory' AND granted
			AND objsubid = 1 AND objid::bigint = (hashtext('netschool.worker.' || $1)::bigint & 4294967295)`, name).Scan(&pid)
		if err != nil {
			t.Fatal(err)
		}
		return pid
	}
	waitTicks := func(n int32) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for ticks.Load() < n {
			if time.Now().After(deadline) {
				t.Fatalf("tick yo‘q: %d", ticks.Load())
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	waitTicks(10)
	if peak.Load() != 1 {
		t.Fatalf("bir vaqtda %d ta tick", peak.Load())
	}
	first := holder()
	if first == 0 {
		t.Fatal("qulf egasi yo‘q")
	}
	// Ega ulanishi uzildi: PostgreSQL qulfni bo‘shatadi, boshqa (yoki o‘sha) Run uni every ichida qayta oladi.
	var killed bool
	if err := db.QueryRowContext(t.Context(), `SELECT pg_terminate_backend($1, 5000)`, first).Scan(&killed); err != nil || !killed {
		t.Fatalf("ega uzilmadi: %v", err)
	}
	before := ticks.Load()
	waitTicks(before + 5)
	if second := holder(); second == 0 || second == first {
		t.Fatalf("qulf qayta olinmadi: %d → %d", first, second)
	}
	// Uzilgan egasining joriy tick’i bilan qisqa ustma-ustlik mumkin (hujjatlangan); undan keyin yana bitta ega.
	peak.Store(0)
	waitTicks(ticks.Load() + 10)
	cancel()
	wg.Wait()
	if peak.Load() != 1 {
		t.Fatalf("bir vaqtda %d ta tick", peak.Load())
	}
	// To‘xtagan ishchi qulfni ushlab qolmaydi.
	deadline := time.Now().Add(3 * time.Second)
	for holder() != 0 {
		if time.Now().After(deadline) {
			t.Fatal("to‘xtagan ishchi qulfni bo‘shatmadi")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Ishchi qulfi bigint kalit maydonida: hashtext int4, shuning uchun yuqori 32 bit 0 yoki 0xFFFFFFFF bo‘ladi va migrator
// kaliti (0x4e534d4947520001, yuqori so‘zi 0x4e534d49) bilan to‘qnashmaydi. Yozuvlar arxivi (7310002) va paketlar (7310003) kaliti bilan ham.
func TestLockKeyAvoidsMigrator(t *testing.T) {
	db := testdb.Empty(t)
	const migrator = int64(0x4e534d4947520001)
	for _, name := range []string{"outbox", "maintenance", "power", "campus", rand.Text()} {
		var key int64
		if err := db.QueryRowContext(t.Context(), `SELECT hashtext('netschool.worker.' || $1)::bigint`, name).Scan(&key); err != nil {
			t.Fatal(err)
		}
		// 7310002 — recordings.service.ts, 7310003 — catalog.service.ts dagi bigint pg_advisory_xact_lock kaliti.
		if high := key >> 32; key == migrator || key == 7310002 || key == 7310003 || (high != 0 && high != -1) {
			t.Fatalf("%s: kalit %#x", name, key)
		}
	}
}
