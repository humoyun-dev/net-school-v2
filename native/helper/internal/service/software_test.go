package service

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/software"
	"github.com/humoyun-dev/net-school/native/helper/internal/update"
)

type softwareWorld struct {
	journal  string
	runs     int
	runErr   error
	reports  []string
	reported error
}

func (w *softwareWorld) agent() *SoftwareAgent {
	return NewSoftwareAgent(SoftwareDeps{
		Fetch: func(context.Context) (*hub.SoftwareAction, error) {
			return &hub.SoftwareAction{ID: "a1", Type: "install", SHA256: "s", Size: 1}, nil
		},
		Report: func(_ context.Context, id string, r software.Result) error {
			if w.reported != nil {
				return w.reported
			}
			w.reports = append(w.reports, id+" "+r.Outcome+" "+r.Code)
			return nil
		},
		Open: func() (*software.Journal, error) { return software.OpenJournal(w.journal) },
		Run: func(context.Context, hub.SoftwareAction) (software.Result, error) {
			w.runs++
			return software.Result{Outcome: software.Done}, w.runErr
		},
	})
}

// settle Step'larni worker tugaguncha aylantiradi.
func settle(t *testing.T, a *SoftwareAgent, now time.Duration) {
	t.Helper()
	for i := 0; i < 200; i++ {
		a.Step(context.Background(), now)
		if !a.worker.Busy() {
			a.Step(context.Background(), now)
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("worker tugamadi")
}

func TestSoftwareActionRunsOnceAndIsReported(t *testing.T) {
	w := &softwareWorld{journal: filepath.Join(t.TempDir(), "s.json")}
	a := w.agent()
	defer a.Stop()
	id := "a1"
	a.Hint(&id)
	settle(t, a, 0)
	settle(t, a, time.Hour)
	if w.runs != 1 || len(w.reports) != 1 || w.reports[0] != "a1 done " {
		t.Fatalf("runs=%d reports=%q", w.runs, w.reports)
	}
	// Qayta ishga tushgan helper ham bajarmaydi.
	b := w.agent()
	defer b.Stop()
	b.Hint(&id)
	settle(t, b, 0)
	if w.runs != 1 {
		t.Fatalf("runs=%d", w.runs)
	}
}

func TestUnreportedResultIsSentAgain(t *testing.T) {
	w := &softwareWorld{journal: filepath.Join(t.TempDir(), "s.json"), reported: errors.New("tarmoq")}
	a := w.agent()
	defer a.Stop()
	id := "a1"
	a.Hint(&id)
	settle(t, a, 0)
	w.reported = nil
	a.Hint(nil)
	settle(t, a, time.Hour)
	if w.runs != 1 || len(w.reports) != 1 {
		t.Fatalf("runs=%d reports=%q", w.runs, w.reports)
	}
}

func TestDownloadFailureIsRetriedThenReported(t *testing.T) {
	w := &softwareWorld{journal: filepath.Join(t.TempDir(), "s.json"), runErr: errors.New("yuklanmadi")}
	a := w.agent()
	defer a.Stop()
	id := "a1"
	a.Hint(&id)
	now := time.Duration(0)
	for i := 0; i < 8; i++ {
		settle(t, a, now)
		now += SoftwareRetry
	}
	if w.runs != SoftwareAttempts || len(w.reports) != 1 || w.reports[0] != "a1 failed download_failed" {
		t.Fatalf("runs=%d reports=%q", w.runs, w.reports)
	}
}

// Hub o'rnatishni faqat shu ro'yxatda `software` bor helper'ga yuboradi: ulanish buzilsa hamma o'rnatish
// "eskirgan helper" bo'lib yiqiladi.
func TestStatusAnnouncesSoftwareSupport(t *testing.T) {
	w := &softwareWorld{journal: filepath.Join(t.TempDir(), "s.json")}
	agent := w.agent()
	defer agent.Stop()
	h := newHarnessWith(t, func(h *harness) { h.svc.d.Software = agent })
	h.steps(2)
	if got := h.lastReport().Features; !slices.Equal(got, []string{"software"}) {
		t.Fatalf("features = %v", got)
	}
}

// Yangilanish natijasi helper hub bilan gaplasha olgandan keyingina yoziladi: aks holda o'rnatuvchi qaytarib
// yuboradigan yangi helper "bajarildi" deb qoldirishi mumkin.
func TestUpdateResultSurvivesWriteFailureAndRestart(t *testing.T) {
	for _, rollback := range []bool{false, true} {
		dir := t.TempDir()
		key, seq := update.PublicKey, update.Sequence
		t.Cleanup(func() { update.PublicKey, update.Sequence = key, seq })
		update.PublicKey, update.Sequence = base64.StdEncoding.EncodeToString(make([]byte, 32)), "2"
		w := &softwareWorld{journal: filepath.Join(dir, "journal")}
		pending, alive := filepath.Join(dir, "pending"), filepath.Join(dir, "signals", "alive")
		newAgent := func() *SoftwareAgent {
			a := w.agent()
			a.d.UpdatePending, a.d.UpdateAlive = pending, alive
			return a
		}
		if err := os.WriteFile(pending, []byte(`{"id":"a1","sequence":2}`), 0600); err != nil {
			t.Fatal(err)
		}
		// Tasdiq faylining ota katalogini keyinroq yaratamiz: birinchi yozish muvaffaqiyatsiz.
		a := newAgent()
		settle(t, a, 0)
		id := "a1"
		a.Hint(&id)
		settle(t, a, 0)
		if len(w.reports) != 0 || w.runs != 0 {
			t.Fatal("tasdiq yozilmasdan natija chiqdi")
		}
		if err := os.Mkdir(filepath.Dir(alive), 0700); err != nil {
			t.Fatal(err)
		}
		settle(t, a, time.Second)
		if len(w.reports) != 0 || w.runs != 0 {
			t.Fatal("o'rnatuvchi qaroridan oldin natija chiqdi")
		}
		if rollback {
			update.Sequence = "1"
		} else {
			if ok, err := update.AcceptAlive(alive, 2); !ok || err != nil {
				t.Fatalf("tasdiq: %v %v", ok, err)
			}
			if err := os.Mkdir(w.journal, 0700); err != nil {
				t.Fatal(err)
			}
			settle(t, a, time.Second)
			if len(w.reports) != 0 {
				t.Fatal("jurnalga yozilmasdan natija chiqdi")
			}
			if err := os.Remove(w.journal); err != nil {
				t.Fatal(err)
			}
		}
		a.Stop()
		b := newAgent()
		b.Hint(&id)
		settle(t, b, time.Second)
		b.Stop()
		expected := "a1 done "
		if rollback {
			expected = "a1 failed rolled_back"
		}
		if !slices.Equal(w.reports, []string{expected}) || w.runs != 0 {
			t.Fatalf("reports=%q runs=%d", w.reports, w.runs)
		}
		if _, err := os.Stat(pending); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("pending: %v", err)
		}
	}
}

func TestSoftwareStopPersistsCompletedResultBeforeNextStep(t *testing.T) {
	w := &softwareWorld{journal: filepath.Join(t.TempDir(), "journal")}
	a := w.agent()
	id := "a1"
	a.Hint(&id)
	completed := make(chan struct{})
	a.d.Run = func(context.Context, hub.SoftwareAction) (software.Result, error) {
		w.runs++
		close(completed)
		return software.Result{Outcome: software.Done, RebootRequired: true}, nil
	}
	a.Step(context.Background(), 0)
	<-completed
	a.Stop()
	j, err := software.OpenJournal(w.journal)
	if err != nil {
		t.Fatal(err)
	}
	if len(j.Unreported()) != 1 || !j.Unreported()[0].Result.RebootRequired {
		t.Fatal("natija saqlanmadi")
	}
	b := w.agent()
	defer b.Stop()
	b.Hint(&id)
	settle(t, b, 0)
	if !slices.Equal(w.reports, []string{"a1 done "}) || w.runs != 1 {
		t.Fatalf("reports=%q runs=%d", w.reports, w.runs)
	}
}

func TestCancelledInstallRemainsPendingAfterStop(t *testing.T) {
	w := &softwareWorld{journal: filepath.Join(t.TempDir(), "journal")}
	a := w.agent()
	a.d.Run = func(ctx context.Context, _ hub.SoftwareAction) (software.Result, error) {
		<-ctx.Done()
		return software.Result{}, ctx.Err()
	}
	id := "a1"
	a.Hint(&id)
	a.Step(context.Background(), 0)
	a.Stop()
	b := w.agent()
	defer b.Stop()
	b.Hint(&id)
	settle(t, b, 0)
	if w.runs != 1 || !slices.Equal(w.reports, []string{"a1 done "}) {
		t.Fatalf("runs=%d reports=%q", w.runs, w.reports)
	}
}

// Dars boshlangani uchun qoldirilgan yangilanish urinish hisoblanmaydi va keyin bajariladi.
func TestDeferredUpdateIsRetriedWithoutLimit(t *testing.T) {
	w := &softwareWorld{journal: filepath.Join(t.TempDir(), "s.json"), runErr: update.ErrDeferred}
	a := w.agent()
	defer a.Stop()
	id := "a1"
	a.Hint(&id)
	for i := range SoftwareAttempts + 2 {
		settle(t, a, time.Duration(i)*SoftwareRetry)
	}
	if w.runs != SoftwareAttempts+2 || len(w.reports) != 0 {
		t.Fatalf("runs=%d reports=%q", w.runs, w.reports)
	}
}
