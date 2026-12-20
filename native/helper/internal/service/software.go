package service

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/software"
	"github.com/humoyun-dev/net-school/native/helper/internal/update"
)

// P2g agenti chegaralari.
const (
	SoftwareRetry    = 30 * time.Second
	SoftwareAttempts = 5
	// softwareStopTimeout xizmat to'xtashi o'rnatishni kutib turmaydi: yuklash va msiexec bekor qilinadi (Windows
	// Installer o'z tranzaksiyasini yakunlaydi yoki qaytaradi), amal keyingi ishga tushishda qayta bajariladi.
	softwareStopTimeout = 2 * time.Second
)

// SoftwareDeps — dastur agenti portlari.
type SoftwareDeps struct {
	Fetch  func(ctx context.Context) (*hub.SoftwareAction, error)
	Report func(ctx context.Context, id string, r software.Result) error
	Open   func() (*software.Journal, error)
	// Run paketni yuklab, tekshirib bajaradi (software.Execute); xato — qayta urinish mumkin.
	Run                        func(ctx context.Context, a hub.SoftwareAction) (software.Result, error)
	UpdatePending, UpdateAlive string
	Log                        func(format string, args ...any)
}

// SoftwareAgent P2g dastur amallari: lock-state ishorasi bo'yicha amalni oladi, o'z worker'ida bajaradi (yuklash va
// msiexec daqiqalab davom etadi — dars bloklashi va inventar kutmaydi) va natijani hub qabul qilguncha yuboradi.
type SoftwareAgent struct {
	d       SoftwareDeps
	worker  *Worker
	ctx     context.Context
	cancel  context.CancelFunc
	journal *software.Journal
	want    string
	// alive hub lock-state javob berdi; confirmed shundan keyingi ishlar bajarildi.
	alive, confirmed bool
	result           *software.Entry
	// attempts yuklash urinishlari (xotirada: qayta ishga tushgan helper yana urinadi).
	attempts          map[string]int
	fetchAt, reportAt time.Duration
	openAt            time.Duration
}

func NewSoftwareAgent(d SoftwareDeps) *SoftwareAgent {
	if d.Log == nil {
		d.Log = func(string, ...any) {}
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &SoftwareAgent{d: d, worker: NewWorker(), ctx: ctx, cancel: cancel, attempts: map[string]int{}}
}

// Hint lock-state'dagi kutilayotgan amal ID'si (nil — yo'q).
func (a *SoftwareAgent) Hint(id *string) {
	a.alive = true
	want := ""
	if id != nil {
		want = *id
	}
	if want != a.want {
		a.want, a.fetchAt = want, 0
	}
}

// Step har xizmat Step'ida; helper katalogi tekshirilgan bo'lishi kerak (jurnal va yuklanmalar shu yerda).
func (a *SoftwareAgent) Step(ctx context.Context, now time.Duration) {
	a.worker.Poll()
	// Worker ishlayotganda jurnal unga emas, finish'ga tegishli — lekin yangi amal olinmaydi.
	if a.journal == nil {
		if now < a.openAt {
			return
		}
		j, err := a.d.Open()
		if err != nil {
			a.openAt = now + SoftwareRetry
			a.d.Log("dastur amallari to'xtatildi: %v", err)
			return
		}
		a.journal = j
	}
	if !a.confirmed {
		if !a.alive {
			return
		}
		ready, err := a.confirmUpdate()
		if err != nil {
			a.d.Log("yangilanish natijasi kutilmoqda: %v", err)
		}
		if !ready {
			return
		}
		a.confirmed = true
	}
	if !a.saveResult() {
		return
	}
	a.report(ctx, now)
	if a.worker.Busy() || a.want == "" || a.journal.Done(a.want) || now < a.fetchAt {
		return
	}
	action, err := a.d.Fetch(ctx)
	a.fetchAt = now + SoftwareRetry
	if err != nil {
		a.d.Log("dastur amali olinmadi: %v", err)
		return
	}
	if action == nil || a.journal.Done(action.ID) {
		return
	}
	act, jobCtx := *action, a.ctx
	a.d.Log("dastur amali %s (%s %s) boshlandi", act.ID, act.Type, act.SHA256)
	a.worker.Go(func() func() {
		result, err := a.d.Run(jobCtx, act)
		return func() { a.finish(act, result, err, now) }
	})
}

// Yangi amal olinishidan oldin tirik qolgan versiya natijasi saqlanadi.
func (a *SoftwareAgent) confirmUpdate() (bool, error) {
	_, own, ok := update.Own()
	if !ok || a.d.UpdatePending == "" {
		return true, nil
	}
	pending, err := update.ReadPending(a.d.UpdatePending)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if errors.Is(err, os.ErrNotExist) {
		// Qo'lda install --confirm ham hub javobini kutadi.
		_, err = update.SignalAlive(a.d.UpdateAlive, own)
		return err == nil, err
	}
	result := pending.Result(own)
	if result.Outcome == software.Done {
		accepted, err := update.SignalAlive(a.d.UpdateAlive, own)
		if !accepted {
			return false, err
		}
	}
	if !a.journal.Done(pending.ID) {
		if err := a.journal.Add(pending.ID, software.Result{Outcome: result.Outcome, Code: result.Code}); err != nil {
			return false, err
		}
	}
	err = os.Remove(a.d.UpdatePending)
	return err == nil, err
}

func (a *SoftwareAgent) finish(act hub.SoftwareAction, result software.Result, err error, started time.Duration) {
	if errors.Is(err, context.Canceled) || errors.Is(err, update.ErrDeferred) {
		a.fetchAt = started + SoftwareRetry
		return
	}
	if err != nil {
		a.attempts[act.ID]++
		a.d.Log("dastur amali %s bajarilmadi (%d-urinish): %v", act.ID, a.attempts[act.ID], err)
		if a.attempts[act.ID] < SoftwareAttempts {
			a.fetchAt = started + SoftwareRetry
			return
		}
		result = software.Result{Outcome: software.Failed, Code: "download_failed"}
	}
	delete(a.attempts, act.ID)
	a.result = &software.Entry{ID: act.ID, Result: result}
	a.d.Log("dastur amali %s natijasi: %+v", act.ID, result)
	a.reportAt = 0
}

func (a *SoftwareAgent) saveResult() bool {
	if a.result == nil {
		return true
	}
	if err := a.journal.Add(a.result.ID, a.result.Result); err != nil {
		a.d.Log("%v", err)
		return false
	}
	a.result = nil
	return true
}

func (a *SoftwareAgent) report(ctx context.Context, now time.Duration) {
	if now < a.reportAt {
		return
	}
	for _, e := range a.journal.Unreported() {
		if err := a.d.Report(ctx, e.ID, e.Result); err != nil {
			if !rejected(err) {
				a.reportAt = now + SoftwareRetry
				a.d.Log("dastur amali %s natijasi yuborilmadi: %v", e.ID, err)
				return
			}
			a.d.Log("hub dastur amali %s natijasini rad etdi, qayta yuborilmaydi: %v", e.ID, err)
		}
		if err := a.journal.MarkReported(e.ID); err != nil {
			a.d.Log("%v", err)
		}
	}
}

// Stop yuklashni va ishlayotgan msiexec'ni bekor qiladi, uzoq kutmaydi.
func (a *SoftwareAgent) Stop() {
	a.cancel()
	a.worker.Stop(softwareStopTimeout)
	a.worker.Poll()
	a.saveResult()
}
