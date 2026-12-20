//go:build linux || darwin

package service

import (
	"context"
	"errors"
	"io"
	"log"
	"os"
	"os/signal"
	"runtime"
	"syscall"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/accounts"
	"github.com/humoyun-dev/net-school/native/helper/internal/browser"
	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/hubstatus"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
	"github.com/humoyun-dev/net-school/native/helper/internal/lock"
	"github.com/humoyun-dev/net-school/native/helper/internal/meshwatch"
	"github.com/humoyun-dev/net-school/native/helper/internal/osrules"
	"github.com/humoyun-dev/net-school/native/helper/internal/software"
	"github.com/humoyun-dev/net-school/native/helper/internal/syscmd"
	"github.com/humoyun-dev/net-school/native/helper/internal/version"
)

// unixEnv Unix xizmatining tashqi dunyosi: yo'llar, buyruqlar, /proc va fayl tizimi ildizlari. Testlarda soxta.
type unixEnv struct {
	GOOS  string
	Paths layout.Paths
	Run   Runner
	// ProcRoot Linux'da `/proc`; ConsoleOwner macOS'da `/dev/console` egasi; FSRoot fayl tizimi ildizi: `/etc`, brauzer siyosati fayllari ("" — haqiqiy).
	ProcRoot     string
	ConsoleOwner func() (uint32, error)
	FSRoot       string
	// Have buyruq tizim papkalarida bormi (syscmd); nil — hech narsa yo'q (polkit/dconf topilmaydi).
	Have func(name string) bool
	// Installer paket o'rnatuvchisi (P2d); nil — dastur agenti yo'q, `features` bo'sh.
	Installer software.UnixInstaller
	Clock     lock.Clock
	LoadHub   func() (Hub, error)
	// VerifyDir helper katalogi ishonchlimi (DirGate): aks holda device.json, helper.key va lock.json o'qilmaydi.
	VerifyDir func() bool
	Log       Logger
}

// Run helper'ni systemd/launchd daemon'i sifatida ishga tushiradi; SIGTERM/SIGINT'da tozalab qaytadi (nil).
func Run() error {
	logger := log.New(os.Stderr, "netschool-helper: ", log.LstdFlags)
	logf := func(format string, args ...any) { logger.Printf(format, args...) }
	p, err := layout.ForOS(runtime.GOOS)
	if err != nil {
		return err
	}
	s := newUnixService(unixEnv{
		GOOS: runtime.GOOS, Paths: p, Run: execRunner, ProcRoot: "/proc", ConsoleOwner: devConsoleOwner,
		Clock:     newUnixClock(),
		Have:      func(name string) bool { _, err := syscmd.Resolve(name); return err == nil },
		Installer: software.NewUnixInstaller(logf),
		LoadHub:   func() (Hub, error) { return LoadHub(p.DeviceJSON, p.HubCA, p.HelperKey) },
		VerifyDir: unixDataDirVerifier(p.HelperData, logf),
		Log:       logf,
	})
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	logf("NetSchool Helper %s ishga tushdi", version.Version)
	runLoop(ctx, s, p.DataRoot)
	logf("NetSchool Helper to'xtadi")
	return nil
}

// runLoop Start, har StepInterval'da Step, ctx bekor bo'lganda Stop (Windows xizmat tsikli bilan bir xil tartib).
func runLoop(ctx context.Context, s *Service, dataRoot string) {
	_ = hubstatus.Clear(dataRoot)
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
	_ = hubstatus.Clear(dataRoot)
	s.Stop()
}

// Ochiq holat faqat mavjud ReportStatus natijasidir. Fayl xatosi hisobotning natijasini o'zgartirmaydi.
type unixReportHub struct {
	Hub
	dataRoot string
}

func (h unixReportHub) ReportStatus(ctx context.Context, status hub.Status) error {
	err := h.Hub.ReportStatus(ctx, status)
	state := hubstatus.Online
	if errors.As(err, new(*HubUnavailableError)) {
		state = hubstatus.ConfigUnavailable
	} else if err != nil {
		state = hubstatus.ReportFailed
	}
	_ = hubstatus.Publish(h.dataRoot, state)
	return err
}

// newUnixService orkestrni Unix portlari bilan yig'adi. Majburlash portlari (hook, process guard, CAD, reyestr
// siyosati, hisob amallari) yo'q: holatda `off`, `os.*` receipt'da `unsupported`.
func newUnixService(e unixEnv) *Service {
	gate := NewDirGate(e.VerifyDir, e.Clock)
	gate.Verified()
	hubClient := NewLazyHub(GatedLoad(gate, e.LoadHub), e.Clock)
	system := unixSystem{goos: e.GOOS, root: e.FSRoot, run: e.Run}
	scan := scanProcFS(e.ProcRoot, e.Paths.CompanionExe)
	if e.GOOS == "darwin" {
		scan = scanPS(e.Run, e.Paths.CompanionExe)
	}
	var agent *SoftwareAgent
	if e.Installer != nil {
		agent = newUnixSoftwareAgent(e, hubClient.(SoftwareHub))
	}
	// Bitta worker: konsol foydalanuvchisini tekshirish Step'ni to'xtatmasin (Windows bilan bir xil).
	worker := NewWorker()
	return New(Deps{
		Worker:    worker,
		Hub:       unixReportHub{Hub: hubClient, dataRoot: e.Paths.DataRoot},
		Software:  agent,
		Baseline:  newUnixBaseline(e, hubClient.(PolicyHub), system, worker),
		Lock:      lock.New(e.Clock, GatedStore(gate, lock.NewFileStore(e.Paths.Lock))),
		Policy:    noopPolicy{},
		Guard:     noopGuard{},
		ProcGuard: noopProcGuard{},
		CAD:       noopCAD{},
		Companion: newCompanionWatch(scan, e.Clock),
		GuardProc: noopChild{},
		Mesh:      unixMesh{meshwatch.New(e.GOOS, e.Run)},
		Sessions:  consoleSessions{goos: e.GOOS, run: e.Run, owner: e.ConsoleOwner},
		Shell:     noopShell{},
		Clock:     e.Clock,
		Log:       e.Log,
		Version:   version.Version,
		DataDir:   gate,
		Inventory: func(s Session, hasSession bool) (*hub.Inventory, error) {
			return accounts.Collect(system, s.ID, hasSession)
		},
	})
}

// newUnixSoftwareAgent P2d dastur agenti: hub (helper kaliti), helper katalogidagi jurnal va yuklanmalar, Linux/macOS
// o'rnatuvchisi. `update` amali o'zini yangilaydi (Windows bilan bir xil paket oqimi, selfupdate_unix.go); dev build'da
// (kalit yo'q) `failed/not_supported`.
func newUnixSoftwareAgent(e unixEnv, h SoftwareHub) *SoftwareAgent {
	p := e.Paths
	return NewSoftwareAgent(SoftwareDeps{
		Fetch: h.SoftwareAction,
		Report: func(ctx context.Context, id string, r software.Result) error {
			return h.ReportSoftwareResult(ctx, id, r)
		},
		Open:          func() (*software.Journal, error) { return software.OpenJournal(p.SoftwareJournal) },
		UpdatePending: p.UpdatePending,
		UpdateAlive:   p.UpdateAlive,
		Run: func(ctx context.Context, a hub.SoftwareAction) (software.Result, error) {
			fetch := func(ctx context.Context, w io.Writer) error { return h.Download(ctx, a.SHA256, w) }
			if a.Type == "update" {
				return runUnixUpdate(ctx, p, h, a, fetch, func(dir string) error { return startUnixInstaller(dir, p.UpdateLog) })
			}
			pkg := software.Package{Type: a.Type, Format: a.Format, SHA256: a.SHA256, Size: a.Size}
			return software.ExecuteUnix(ctx, pkg, p.Packages, fetch, e.Installer)
		},
		Log: e.Log,
	})
}

// newUnixBaseline bazaviy siyosat agenti: siyosatni hub'dan oladi va keshlaydi, brauzer siyosatini managed
// JSON/plist fayllari bilan qo'llaydi (`applied` faqat fayl yozilib qaytib o'qilgach). `os.*`: Linux'da engine
// (standart foydalanuvchi, polkit, dconf), macOS'da `unsupported/mdm_required`. Chrome/Edge o'rnatilmagan bo'lsa ham fayllar yoziladi (o'rnatilganda
// o'qiladi); Chrome siyosatni haqiqatan qo'llagani runbook'da tekshiriladi. Boshqarilmaydigan brauzer aniqlash
// yo'q (Unmanaged nil): `browser.onlyManaged` `unsupported`.
func newUnixBaseline(e unixEnv, h PolicyHub, system unixSystem, worker *Worker) *PolicyAgent {
	p := e.Paths
	osApply := unsupportedOS
	var osPending func() bool
	if e.GOOS == "linux" {
		have := e.Have
		if have == nil {
			have = func(string) bool { return false }
		}
		d := osrules.Deps{
			AppBlock:  osrules.NewPolkitBlock(e.FSRoot, have, e.Run, e.Log),
			Wallpaper: osrules.NewDconfWallpaper(e.FSRoot, e.Run, have, e.Log),
			Log:       e.Log,
		}
		if p.OSState != "" {
			d.LoadState = func() ([]byte, error) { return readOptional(p.OSState) }
			d.SaveState = func(raw []byte) error { return writeReplace(p.OSState, raw) }
		}
		engine := osrules.NewEngine(d)
		osApply, osPending = osPort(engine, system.Console, worker, e.Log), engine.Pending
	}
	return NewPolicyAgent(PolicyDeps{
		Fetch: func(ctx context.Context) ([]byte, error) {
			_, raw, err := h.BaselinePolicyRaw(ctx)
			return raw, err
		},
		Report:    h.ReportPolicyReceipt,
		LoadCache: func() ([]byte, error) { return readOptional(p.BaselineCache) },
		SaveCache: func(raw []byte) error { return writeReplace(p.BaselineCache, raw) },
		Apply: func(pol hub.BaselinePolicy) ([]string, error) {
			files, err := browser.UnixFiles(e.GOOS, pol, p.HelperExe)
			if err != nil {
				return nil, err
			}
			return browser.ApplyUnix(e.FSRoot, files)
		},
		OS:        osApply,
		OSPending: osPending,
		Log:       e.Log,
	})
}

// unixMesh meshwatch.Watcher: MeshAgent o'rnatilmagan bo'lsa Check buni jurnalga bir marta yozadi, Restart esa
// sukut bilan hech narsa qilmaydi (hub oflayn deyishi o'rnatilmagan agentni "tiklash" urinishiga sabab emas).
type unixMesh struct{ w *meshwatch.Watcher }

func (m unixMesh) Check() (string, error) { return m.w.Check() }
func (m unixMesh) Restart() error {
	if err := m.w.Restart(); !errors.Is(err, meshwatch.ErrNotInstalled) {
		return err
	}
	return nil
}

// unixDataDirVerifier helper katalogi: oddiy katalog (symlink emas), egasi root va guruh/boshqalarga yopiq (0700).
// Yiqilish bir marta, tiklanish bir marta jurnalga yoziladi.
func unixDataDirVerifier(dir string, log Logger) func() bool {
	failedLogged := false
	return func() bool {
		err := checkTrustedDir(dir)
		if err != nil {
			if !failedLogged {
				log("helper katalogi tekshiruvdan o'tmadi, konfiguratsiya o'qilmaydi (har %s qayta uriniladi): %v", VerifyRetry, err)
				failedLogged = true
			}
			return false
		}
		if failedLogged {
			log("helper katalogi tekshirildi, konfiguratsiya yuklanadi")
		}
		return true
	}
}

func checkTrustedDir(dir string) error {
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	switch {
	case !ok:
		return errors.New("katalog egasi o'qilmadi")
	case !fi.IsDir():
		return errors.New("oddiy katalog emas (symlink?)")
	case st.Uid != 0:
		return errors.New("egasi root emas")
	case fi.Mode().Perm()&0o077 != 0:
		return errors.New("guruh yoki boshqalar kira oladi (0700 kerak)")
	}
	return nil
}
