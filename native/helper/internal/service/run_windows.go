//go:build windows

package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"golang.org/x/sys/windows"
	winsvc "golang.org/x/sys/windows/svc"

	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/humoyun-dev/net-school/native/helper/internal/accounts"
	"github.com/humoyun-dev/net-school/native/helper/internal/cad"
	"github.com/humoyun-dev/net-school/native/helper/internal/fsacl"
	"github.com/humoyun-dev/net-school/native/helper/internal/guard"
	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/keepawake"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
	"github.com/humoyun-dev/net-school/native/helper/internal/lock"
	"github.com/humoyun-dev/net-school/native/helper/internal/meshwatch"
	"github.com/humoyun-dev/net-school/native/helper/internal/policy"
	"github.com/humoyun-dev/net-school/native/helper/internal/procguard"
	"github.com/humoyun-dev/net-school/native/helper/internal/session"
	"github.com/humoyun-dev/net-school/native/helper/internal/software"
	"github.com/humoyun-dev/net-school/native/helper/internal/supervise"
	"github.com/humoyun-dev/net-school/native/helper/internal/update"
	"github.com/humoyun-dev/net-school/native/helper/internal/version"
)

// Name Windows xizmati nomi (Global Constraints).
const Name = "NetSchoolHelper"

// stopWaitHint SCM'ga to'xtash qancha davom etishi mumkinligi: Step tsikli bekor qilinadi, keyin Ctrl+Alt+Del
// PowerShell bilan qaytariladi (StopTimeout) va worker'dagi ish kutiladi (WorkerStopTimeout).
const stopWaitHint = StopTimeout + WorkerStopTimeout + 15*time.Second

// paths helper ishlatadigan fayllar. Hammasi Known Folders'dan: muhit o'zgaruvchilariga ishonilmaydi.
//
// Helper hamma faylini faqat o'z katalogidan, `%ProgramData%\NetSchool\helper\`dan oladi (ACL: faqat SYSTEM va
// Administrators, o'qish ham; `install` o'rnatadi, xizmat har ishga tushishda fsacl.HardenHelperData bilan qayta
// o'rnatadi):
//   - `device.json` — hub konfiguratsiyasi (hubOrigin, deviceId; Companion enroll formati, install nusxalaydi);
//   - `hub-ca.pem` — hub CA'si; yo'q bo'lsa tizim root'lari (install nusxalaydi, agar enroll'da bo'lgan bo'lsa);
//   - `helper.key`, `lock.json`, `policy-journal.json`, `cad-journal.json`, `baseline.json`, `os-state.json`,
//     `wallpaper-<SID>.json` (oboi qulfi jurnallari), `accounts-journal.json`.
//
// Companion katalogi (`%ProgramData%\NetSchool\companion\`) umuman o'qilmaydi: unga oddiy foydalanuvchi fayl qo'sha
// oladi (ProgramData standart ACL'i), masalan soxta `hub-ca.pem` — shunda helper hub'ga ulanolmay, lock hech qachon
// yoqilmasdi. Fayllar yo'q bo'lsa xizmat ochiq holatda ishlaydi, hisobot yubormaydi va buni bir marta jurnalga yozadi.
type paths struct {
	dataRoot, helperData                             string
	deviceJSON, hubCA                                string
	helperKey, lock, policyJournal, cadJournal       string
	baselineCache, browserDir, osState               string
	appLockerJournal, appxSnapshot                   string
	accountsJournal                                  string
	softwareJournal, packages                        string
	updateDir, updatePending, updateAlive, updateLog string
	helperExe, companionExe, explorerExe             string
}

func resolvePaths() (paths, error) {
	data, err := windows.KnownFolderPath(windows.FOLDERID_ProgramData, 0)
	if err != nil {
		return paths{}, fmt.Errorf("%%ProgramData%% aniqlanmadi: %w", err)
	}
	pf, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		return paths{}, fmt.Errorf("%%ProgramFiles%% aniqlanmadi: %w", err)
	}
	root, err := windows.KnownFolderPath(windows.FOLDERID_Windows, 0)
	if err != nil {
		return paths{}, fmt.Errorf("%%SystemRoot%% aniqlanmadi: %w", err)
	}
	l := layout.New(pf, data, root)
	return paths{
		accountsJournal:  l.AccountsJournal,
		softwareJournal:  l.SoftwareJournal,
		packages:         l.Packages,
		updateDir:        l.UpdateDir,
		updatePending:    l.UpdatePending,
		updateAlive:      l.UpdateAlive,
		updateLog:        l.UpdateLog,
		dataRoot:         l.DataRoot,
		helperData:       l.HelperData,
		deviceJSON:       l.DeviceJSON,
		hubCA:            l.HubCA,
		helperKey:        l.HelperKey,
		lock:             l.Lock,
		policyJournal:    l.PolicyJournal,
		cadJournal:       l.CADJournal,
		baselineCache:    l.BaselineCache,
		browserDir:       l.BrowserDir,
		osState:          l.OSState,
		appLockerJournal: l.AppLockerJournal,
		appxSnapshot:     l.AppxSnapshot,
		helperExe:        l.HelperExe,
		companionExe:     l.CompanionExe,
		explorerExe:      l.Explorer,
	}, nil
}

// Run helper'ni Windows xizmati sifatida ishga tushiradi (SCM'dan chaqirilganda). Xizmat to'xtaguncha qaytmaydi.
func Run() error { return winsvc.Run(Name, &handler{}) }

type handler struct{}

func (*handler) Execute(_ []string, requests <-chan winsvc.ChangeRequest, changes chan<- winsvc.Status) (bool, uint32) {
	changes <- winsvc.Status{State: winsvc.StartPending}
	log := openEventLogger()
	defer log.Close()

	p, err := resolvePaths()
	if err != nil {
		log.Warn("ishga tushmadi: %v", err)
		return true, 1
	}
	// O'z-o'zini tiklash: ma'lumot katalogining egasi va himoyalangan DACL'i hech narsa o'qilishidan oldin qayta
	// o'rnatiladi. Hardening yiqilsa yoki katalog undan keyin ham ishonchli bo'lmasa, device.json, hub-ca.pem,
	// helper.key va lock.json o'qilmaydi (GatedLoad, GatedStore): xizmat hub'siz va ochiq holatda ishlaydi, DirGate
	// har VerifyRetry (60 s) da qayta uradi va o'tgach konfiguratsiya odatdagidek yuklanadi.
	clock := newSystemClock()
	gate := NewDirGate(dataDirVerifier(p, log), clock)
	gate.Verified()

	// Job: Companion va guard xizmat jarayoni bilan birga o'ladi (oldingi nusxaning yetim jarayonlari qolmaydi).
	// Har sessiyaga alohida Job (Windows Job'ni bitta sessiyaga bog'laydi); Job yaratilmasa ishga tushirish xatosi
	// Supervisor orqali jurnalga yoziladi va qayta urinadi.
	jobs := session.NewSessionJobs()
	defer jobs.Close()
	var startUser userStarter = jobs.StartAsUser
	startSystem := jobs.StartAsSystemInSession

	var pg ProcGuard
	if scanner, err := procguard.NewScanner(); err != nil {
		log.Warn("process guard: %v", err)
		pg = failedProcGuard{err: err}
	} else {
		pg = scanner
	}

	listener := &lazyListener{}
	link := guard.NewLink(listener)
	// Native messaging host (o'quvchi nomidan) xizmat yaratilish vaqtini o'qiy olsin; bo'lmasa host Companion pipe'ini
	// rad etadi (fail-closed: web filtri `extension_missing`).
	if err := AllowInteractiveQuery(); err != nil {
		log.Warn("xizmat jarayoni DACL'i yangilanmadi: %v", err)
	}
	hubClient := NewLazyHub(GatedLoad(gate, func() (Hub, error) { return LoadHub(p.deviceJSON, p.hubCA, p.helperKey) }), clock)
	system := accounts.NewSystem()
	// Bitta worker: inventar, hisob amali va konsol tekshiruvi DC'ni kutsa ham Step (dars bloki) to'xtamaydi.
	worker := NewWorker()
	// Faqat shovqinli agent ogohlantirishlari (UnlockAll, hisob qayta urinishi) limiter ortida; Service.Log va
	// dataDirVerifier to'g'ridan-to'g'ri yozadi (tiklanishdan keyingi xato yashirilmasin). Har agentga alohida limiter.
	warnBaseline, warnAccounts, warnSoftware := new(logLimiter).wrap(log.Warn), new(logLimiter).wrap(log.Warn), new(logLimiter).wrap(log.Warn)
	s := New(Deps{
		Hub:       hubClient,
		Worker:    worker,
		Baseline:  newBaselineAgent(p, hubClient.(PolicyHub), system, worker, warnBaseline),
		Accounts:  newAccountAgent(p, hubClient.(AccountHub), system, worker, warnAccounts),
		Software:  newSoftwareAgent(p, hubClient.(SoftwareHub), warnSoftware),
		Lock:      lock.New(clock, GatedStore(gate, lock.NewFileStore(p.lock))),
		Policy:    policy.NewPolicy(policy.NewRegistry(), p.policyJournal),
		Guard:     link,
		ProcGuard: pg,
		CAD:       cad.NewGuard(cad.NewKeyboardFilter(), p.cadJournal),
		Companion: NewSessionChild("companion", companionLauncher(startUser, p.companionExe), supervise.SystemClock{}),
		GuardProc: NewSessionChild("guard", func(s Session) supervise.Launcher {
			return launcher(func() (supervise.Proc, error) {
				return startSystem(toSession(s), p.helperExe, []string{"guard"})
			})
		}, supervise.SystemClock{}),
		Mesh:     windowsMesh{},
		Sessions: consoleSessions{},
		Shell:    newExplorerShell(p.explorerExe),
		Clock:    clock,
		Log:      log.Warn,
		Version:  version.Version,
		DataDir:  gate,
		Inventory: func(s Session, hasSession bool) (*hub.Inventory, error) {
			return accounts.Collect(system, s.ID, hasSession)
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	linkDone := make(chan struct{})
	go func() {
		defer close(linkDone)
		link.Run(ctx)
	}()

	// Start sekin bo'lishi mumkin (PowerShell): SCM ishga tushish muddatiga tushmaslik uchun Running'dan keyin,
	// Step bilan bir goroutine'da (Start/Step/Stop ketma-ketligi shu goroutine'da).
	stepDone := make(chan struct{})
	go func() {
		defer close(stepDone)
		s.Start(ctx)
		t := time.NewTicker(StepInterval)
		defer t.Stop()
		for ctx.Err() == nil {
			s.Step(ctx)
			select {
			case <-ctx.Done():
			case <-t.C:
			}
		}
	}()

	if release, err := keepawake.Hold("NetSchool: sinf kompyuteri uxlamaydi"); err != nil {
		log.Warn("uyquni taqiqlab bo'lmadi: %v", err)
	} else {
		defer release()
	}

	const accepts = winsvc.AcceptStop | winsvc.AcceptShutdown | winsvc.AcceptSessionChange
	changes <- winsvc.Status{State: winsvc.Running, Accepts: accepts}
	log.Info("NetSchool Helper %s ishga tushdi", version.Version)

loop:
	for req := range requests {
		switch req.Cmd {
		case winsvc.Interrogate:
			changes <- req.CurrentStatus
		case winsvc.Stop, winsvc.Shutdown:
			break loop
		case winsvc.SessionChange:
			// Logon, logoff, konsol ulanishi/uzilishi: Step faol sessiyani qayta so'raydi va o'zgargan bo'lsa
			// Supervisor'larni, siyosatni va process guard'ni ko'chiradi.
			s.NotifySessionChange()
		}
	}

	changes <- winsvc.Status{State: winsvc.StopPending, WaitHint: uint32(stopWaitHint / time.Millisecond)}
	cancel()
	<-stepDone
	<-linkDone
	listener.Close()
	s.Stop()
	log.Info("NetSchool Helper to'xtadi")
	return false, 0
}

// newSoftwareAgent P2g dastur agenti: hub (helper kaliti), helper katalogidagi jurnal va yuklanmalar, msiexec.
func newSoftwareAgent(p paths, h SoftwareHub, warn func(string, ...any)) *SoftwareAgent {
	installer := software.NewInstaller()
	return NewSoftwareAgent(SoftwareDeps{
		Fetch: h.SoftwareAction,
		Report: func(ctx context.Context, id string, r software.Result) error {
			return h.ReportSoftwareResult(ctx, id, r)
		},
		Open:          func() (*software.Journal, error) { return software.OpenJournal(p.softwareJournal) },
		UpdatePending: p.updatePending,
		UpdateAlive:   p.updateAlive,
		Run: func(ctx context.Context, a hub.SoftwareAction) (software.Result, error) {
			// Unix paketi (deb, rpm, pkg) Windows'da yuklanmasdan rad etiladi.
			if r := software.RefuseOnWindows(a.Format); r != nil {
				return *r, nil
			}
			fetch := func(ctx context.Context, w io.Writer) error { return h.Download(ctx, a.SHA256, w) }
			if a.Type == "update" {
				return runUpdate(ctx, p, h, a, fetch)
			}
			return software.Execute(ctx, software.Package{Type: a.Type, SHA256: a.SHA256, Size: a.Size, Publishers: a.Publishers}, p.packages, fetch, installer)
		},
		Log: warn,
	})
}

// newAccountAgent P2h hisob amallari agenti: hub (helper kaliti), helper katalogidagi jurnal va Windows hisoblari.
func newAccountAgent(p paths, h AccountHub, system accounts.System, worker *Worker, warn func(string, ...any)) *AccountAgent {
	return NewAccountAgent(AccountDeps{
		Fetch:  h.AccountAction,
		Report: h.ReportAccountResult,
		Open:   func() (*accounts.Journal, error) { return accounts.OpenJournal(p.accountsJournal) },
		System: system,
		Worker: worker,
		Log:    warn,
	})
}

// dataDirVerifier helper katalogini himoyalaydi va tekshiradi: true faqat xatosiz va katalog ishonchli (egasi
// Administrators/SYSTEM, himoyalangan DACL, reparse point emas) bo'lsa. Yiqilish bir marta, tiklanish bir marta
// jurnalga yoziladi (har 60 s emas).
func dataDirVerifier(p paths, log *eventLogger) func() bool {
	failedLogged := false
	return func() bool {
		res, err := fsacl.HardenHelperData(p.dataRoot, p.helperData)
		if err == nil {
			var ok bool
			ok, err = fsacl.IsTrustedDir(p.helperData)
			if err == nil && !ok {
				err = errors.New("egasi yoki DACL ishonchli emas")
			}
		}
		if err != nil {
			if !failedLogged {
				log.Warn("helper katalogi tekshiruvdan o'tmadi, konfiguratsiya o'qilmaydi (har %s qayta uriniladi): %v", VerifyRetry, err)
				failedLogged = true
			}
			return false
		}
		if res.RootReplaced {
			log.Warn("%s", fsacl.RootReplacedWarning)
		}
		if res.HelperReplaced {
			log.Warn("helper katalogining egasi yoki DACL'i begona edi: katalog yangidan yaratildi (%s)", p.helperData)
		}
		if failedLogged {
			log.Info("helper katalogi tekshirildi, konfiguratsiya yuklanadi")
		}
		return true
	}
}

// companionLauncher Companion'ni himoyalangan SD va tozalangan muhit bilan (session.CompanionLaunch, aniq) ishga
// tushiradi.
func companionLauncher(start userStarter, exe string) func(Session) supervise.Launcher {
	return func(s Session) supervise.Launcher {
		return launcher(func() (supervise.Proc, error) { return start(toSession(s), exe, nil, session.CompanionLaunch) })
	}
}

func toSession(s Session) session.Session { return session.Session{ID: s.ID, UserSID: s.UserSID} }

type launcher func() (supervise.Proc, error)

func (l launcher) Start() (supervise.Proc, error) { return l() }

type windowsMesh struct{}

func (windowsMesh) Check() (string, error) { return meshwatch.Check() }
func (windowsMesh) Restart() error         { return meshwatch.Restart() }

type consoleSessions struct{}

func (consoleSessions) ActiveConsole() (Session, bool, error) {
	s, ok, err := session.ActiveConsole()
	return Session{ID: s.ID, UserSID: s.UserSID}, ok, err
}

// lazyListener guard pipe'ini birinchi Accept'da yaratadi; yaratilmasa xato qaytaradi va Link RetryDelay'dan
// keyin qayta uradi (xato Link.LastError orqali jurnalga tushadi). Accept va Close bitta Link.Run goroutine'idan
// va undan keyin chaqiriladi.
type lazyListener struct{ l *guard.PipeListener }

func (z *lazyListener) Accept(ctx context.Context) (io.ReadWriteCloser, error) {
	if z.l == nil {
		l, err := guard.Listen()
		if err != nil {
			return nil, err
		}
		z.l = l
	}
	return z.l.Accept(ctx)
}

func (z *lazyListener) Close() {
	if z.l != nil {
		_ = z.l.Close()
	}
}

// failedProcGuard procguard.NewScanner yiqilganda: bloklash paytida `failed`.
type failedProcGuard struct{ err error }

func (f failedProcGuard) Start(uint32) error             { return f.err }
func (failedProcGuard) Stop()                            {}
func (failedProcGuard) State() string                    { return hub.ComponentFailed }
func (f failedProcGuard) Stats() (uint64, uint64, error) { return 0, 0, f.err }

// runUpdate o'zini yangilash: paketni yuklab tekshiradi va undagi o'rnatuvchini ishga tushiradi.
func runUpdate(ctx context.Context, p paths, h SoftwareHub, a hub.SoftwareAction, fetch software.Fetcher) (software.Result, error) {
	key, own, ok := update.Own()
	if !ok {
		return software.Result{Outcome: software.Failed, Code: "not_supported"}, nil
	}
	file := filepath.Join(p.packages, a.SHA256+".nsu")
	defer func() { _ = os.Remove(file) }()
	refused, err := software.Download(ctx, software.Package{SHA256: a.SHA256, Size: a.Size}, file, fetch)
	if err != nil {
		return software.Result{}, err
	}
	if refused != nil {
		return *refused, nil
	}
	r, err := update.Apply(ctx, a.ID, file, update.Deps{
		Key: key, Own: own, Arch: runtime.GOARCH, OS: runtime.GOOS, Dir: p.updateDir, Pending: p.updatePending,
		StillWanted: func(ctx context.Context) (bool, error) {
			now, err := h.SoftwareAction(ctx)
			return err == nil && now != nil && now.ID == a.ID, err
		},
		Install: func(dir string) error { return startInstaller(dir, p.updateLog) },
	})
	return software.Result{Outcome: r.Outcome, Code: r.Code}, err
}

// startInstaller paketdagi o'rnatuvchini xizmat Job'idan tashqarida va ctx'siz ishga tushiradi: u shu xizmatni
// to'xtatadi va o'zi ishlashda davom etishi kerak (o'rtada o'ldirilsa orqaga qaytarish ham bajarilmaydi). Job'ga faqat
// session paketi aniq qo'shgan jarayonlar kiradi (xizmatning o'zi emas), shuning uchun oddiy exec yetarli.
func startInstaller(dir, logPath string) error {
	log, err := os.Create(logPath)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd := exec.Command(filepath.Join(dir, layout.HelperExe), "install", "--companion-dir", dir, "--confirm")
	cmd.Stdout, cmd.Stderr = log, log
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_PROCESS_GROUP}
	return cmd.Run()
}
