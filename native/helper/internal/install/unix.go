//go:build !windows

package install

import (
	"crypto/ed25519"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/humoyun-dev/net-school/native/helper/internal/browser"
	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
	"github.com/humoyun-dev/net-school/native/helper/internal/osrules"
	"github.com/humoyun-dev/net-school/native/helper/internal/syscmd"
)

// Unix Linux (systemd) va macOS (launchd) uchun o'rnatuvchi. Windows `Install`idan farqli, OS ish vaqtida `OS`
// maydoni bilan tanlanadi, shuning uchun ikkala OS ham Linux'da test qilinadi.
type Unix struct {
	OS    string       // "linux" yoki "darwin"
	Root  string       // fayllar yoziladigan ildiz prefiksi; haqiqiy tizimda "" (testlarda t.TempDir())
	Paths layout.Paths // prefikssiz, haqiqiy tizim yo'llari (unit/plist ichiga shular yoziladi)
	Euid  func() int
	Cmd   Commander
	// Have buyruq bormi; nil — syscmd bilan tekshiriladi (testlar uchun).
	Have func(name string) bool
	Self string // o'rnatilayotgan helper binary'si
	// WaitConfirmed `--confirm`da yangi helper hub'ga yetganini kutadi (path — update-alive); nil — umumiy waitConfirmed.
	WaitConfirmed func(path string, out io.Writer) error
}

// Commander tizim buyruqlari (systemctl, launchctl) porti: testlarda soxta.
type Commander interface {
	Run(name string, args ...string) error
}

type execCommander struct{}

func (execCommander) Run(name string, args ...string) error {
	exe, err := syscmd.Resolve(name)
	if err != nil {
		return err
	}
	if out, err := exec.Command(exe, args...).CombinedOutput(); err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

// NewUnix joriy tizim uchun o'rnatuvchi (goos — runtime.GOOS).
func NewUnix(goos string) (*Unix, error) {
	p, err := layout.ForOS(goos)
	if err != nil {
		return nil, err
	}
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if self, err = filepath.EvalSymlinks(self); err != nil {
		return nil, err
	}
	return &Unix{OS: goos, Paths: p, Euid: os.Geteuid, Cmd: execCommander{}, Self: self}, nil
}

// ErrNotRoot o'rnatuvchi buyruqlari root (euid 0) talab qiladi.
var ErrNotRoot = errors.New("root huquqi kerak: buyruqni root sifatida ishga tushiring (masalan, sudo netschool-helper ...)")

// Servis nomlari va yo'llari (spec §4).
const (
	systemdUnitPath = "/etc/systemd/system/netschool-helper.service"
	systemdUnitName = "netschool-helper.service"
	desktopPath     = "/etc/xdg/autostart/netschool-companion.desktop"
	daemonLabel     = "uz.netschool.helper"
	daemonPlistPath = "/Library/LaunchDaemons/uz.netschool.helper.plist"
	agentLabel      = "uz.netschool.companion"
	agentPlistPath  = "/Library/LaunchAgents/uz.netschool.companion.plist"
)

// SystemdUnit helper xizmati unit'i. StartLimitIntervalSec=0: 1 s kechikish bilan qayta ishga tushish systemd'ning
// start chegarasiga (10 s'da 5) tushib to'xtab qolmasin. KillMode=mixed: to'xtatishda SIGTERM faqat helper'ga boradi
// (cgroup'dagi `systemd-run --wait` mijozi o'rnatuvchi tugamasdan o'lmaydi), helper chiqqach qolganlari SIGKILL oladi.
func SystemdUnit(exe string) string {
	return "[Unit]\nDescription=NetSchool Helper\nAfter=network-online.target\nWants=network-online.target\nStartLimitIntervalSec=0\n\n" +
		"[Service]\nType=simple\nUser=root\nExecStart=" + exe + " run\nRestart=always\nRestartSec=1\nKillMode=mixed\n\n" +
		"[Install]\nWantedBy=multi-user.target\n"
}

// DesktopEntry Linux'da har foydalanuvchi sessiyasida Companion'ni ishga tushiradi (XDG autostart).
func DesktopEntry(companionExe string) string {
	return "[Desktop Entry]\nType=Application\nName=NetSchool Companion\nExec=" + companionExe +
		"\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n"
}

func plist(label string, extra string, args ...string) string {
	var b strings.Builder
	esc := func(s string) string {
		var e strings.Builder
		_ = xml.EscapeText(&e, []byte(s))
		return e.String()
	}
	b.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n")
	b.WriteString("\t<key>Label</key>\n\t<string>" + esc(label) + "</string>\n\t<key>ProgramArguments</key>\n\t<array>\n")
	for _, a := range args {
		b.WriteString("\t\t<string>" + esc(a) + "</string>\n")
	}
	b.WriteString("\t</array>\n\t<key>RunAtLoad</key>\n\t<true/>\n\t<key>KeepAlive</key>\n\t<true/>\n" + extra + "</dict>\n</plist>\n")
	return b.String()
}

// LaunchdDaemonPlist helper uchun root daemon plist'i. ThrottleInterval=1: Linux'dagi RestartSec=1 bilan bir xil.
func LaunchdDaemonPlist(exe string) string {
	return plist(daemonLabel, "\t<key>ThrottleInterval</key>\n\t<integer>1</integer>\n", exe, "run")
}

// LaunchAgentPlist Companion'ni har Aqua (grafik) sessiyada ishga tushiradi.
func LaunchAgentPlist(companionExe string) string {
	return plist(agentLabel, "\t<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>\n", companionExe)
}

// mkdirAll MkdirAll kabi, lekin yangi yaratilgan papkalarni umask'dan qat'i nazar 0755 qiladi (root umask 077
// bo'lsa /etc/xdg/autostart 0700 bo'lib qolib, autostart jimgina ishlamay qolardi).
func mkdirAll(dir string) error {
	if _, err := os.Stat(dir); err == nil {
		return nil
	}
	if err := mkdirAll(filepath.Dir(dir)); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	return os.Chmod(dir, 0o755)
}

func (u *Unix) abs(p string) string { return filepath.Join(u.Root, p) }

func (u *Unix) requireRoot() error {
	if u.Euid() != 0 {
		return ErrNotRoot
	}
	return nil
}

// secureDir dir'ni yaratadi (yo'q bo'lsa), uning oddiy papka (havola emas) va root yoki joriy jarayon egaligida
// ekanini tekshiradi, so'ng ruxsatni mode qiladi: oddiy foydalanuvchi egalik qilgan papka orqali fayl almashtira olmasin.
func (u *Unix) secureDir(dir string, mode fs.FileMode) error {
	full := u.abs(dir)
	if err := mkdirAll(filepath.Dir(full)); err != nil {
		return err
	}
	if err := os.Mkdir(full, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	fi, err := os.Lstat(full)
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return fmt.Errorf("%s oddiy papka emas (simvolik havola yoki fayl)", dir)
	}
	if uid, ok := ownerUID(fi); ok && uid != 0 && int(uid) != os.Geteuid() {
		return fmt.Errorf("%s egasi root emas (uid %d)", dir, uid)
	}
	return os.Chmod(full, mode)
}

// writeFile data'ni shu papkadagi vaqtinchalik fayl + rename bilan yozadi: yarim fayl ko'rinmaydi, mode umask'siz.
func writeFile(path string, data []byte, mode fs.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".ns-*")
	if err != nil {
		return fmt.Errorf("%s yozilmadi: %w", path, err)
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Chmod(mode)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		return fmt.Errorf("%s yozilmadi: %w", path, err)
	}
	return nil
}

func (u *Unix) writeSystemFile(path string, data string) error {
	full := u.abs(path)
	if err := mkdirAll(filepath.Dir(full)); err != nil {
		return err
	}
	return writeFile(full, []byte(data), 0o644)
}

// copyBinary Self'ni dst'ga 0755 bilan nusxalaydi (bir xil fayl bo'lsa tegmaydi).
func copyBinary(src, dst string) error {
	if a, aerr := os.Stat(src); aerr == nil {
		if b, berr := os.Stat(dst); berr == nil && os.SameFile(a, b) {
			return os.Chmod(dst, 0o755)
		}
	}
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return writeFile(dst, data, 0o755)
}

// copyTree src daraxtini dst'ga nusxalaydi: papkalar 0755, fayllar egasi/guruhi yozadigan bitlarsiz (ijro biti
// saqlanadi), simvolik havolalar havola bo'lib qoladi (macOS .app paketi ularga tayanadi). skip (nil bo'lishi
// mumkin) true qaytargan yo'l (src'ga nisbatan) nusxalanmaydi.
func copyTree(src, dst string, skip func(rel string) bool) error {
	return filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if skip != nil && skip(rel) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dst, rel)
		switch {
		case d.IsDir():
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			return os.Chmod(target, 0o755)
		case d.Type()&fs.ModeSymlink != 0:
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			return os.Symlink(link, target)
		case d.Type().IsRegular():
			fi, err := d.Info()
			if err != nil {
				return err
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			return writeFile(target, data, fi.Mode().Perm()&0o755|0o444)
		default:
			return fmt.Errorf("%s: qo'llab-quvvatlanmaydigan fayl turi", path)
		}
	})
}

// sameDir a va b bitta papkami (symlink'lar yechilgach). Biri yo'q bo'lsa false.
func sameDir(a, b string) bool {
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	return errA == nil && errB == nil && ra == rb
}

// swapDir staged papkani dir o'rniga qo'yadi; eskisi muvaffaqiyatdan keyin o'chiriladi.
func swapDir(staged, dir string) error {
	old := dir + ".old"
	if err := os.RemoveAll(old); err != nil {
		return err
	}
	hadOld := true
	if err := os.Rename(dir, old); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		hadOld = false
	}
	if err := os.Rename(staged, dir); err != nil {
		if hadOld {
			_ = os.Rename(old, dir)
		}
		return err
	}
	return os.RemoveAll(old)
}

func (u *Unix) checkPaths() error {
	p := u.Paths
	for name, v := range map[string]string{
		"InstallRoot": p.InstallRoot, "HelperDir": p.HelperDir, "HelperExe": p.HelperExe, "CompanionDir": p.CompanionDir,
		"CompanionExe": p.CompanionExe, "DataRoot": p.DataRoot, "HelperData": p.HelperData, "DeviceJSON": p.DeviceJSON,
		"HubCA": p.HubCA, "HelperKey": p.HelperKey, "HelperKeyPending": p.HelperKeyPending,
	} {
		if !strings.HasPrefix(v, "/") {
			return fmt.Errorf("layout.%s=%q: mutlaq yo'l emas", name, v)
		}
	}
	return nil
}

// Install helper'ni va Companion paketini (companionSrc) joyiga qo'yadi, daemon va Companion autostart'ini yozadi
// va daemon'ni ishga tushiradi. Helper konfiguratsiyasi (device.json, helper.key, hub-ca.pem) enroll'dan: yo'q
// bo'lsa daemon baribir o'rnatiladi va ogohlantirish chiqadi.
//
// confirm (faqat o'zini yangilash): eskilari `*.old` bo'lib qoladi, xizmat qayta ishga tushadi va yangi helper hub'ga
// yetgunicha kutiladi; har xatoda eski fayllar va xizmat qaytadi (installConfirmed). `confirm`siz xatti-harakat o'zgarmaydi.
func (u *Unix) Install(companionSrc string, confirm bool, out io.Writer) error {
	if err := u.requireRoot(); err != nil {
		return err
	}
	if err := u.checkPaths(); err != nil {
		return err
	}
	p := u.Paths
	companionSrc, err := filepath.Abs(companionSrc)
	if err != nil {
		return err
	}
	rel := strings.TrimPrefix(p.CompanionExe, p.CompanionDir+"/")
	if fi, err := os.Stat(filepath.Join(companionSrc, rel)); err != nil || !fi.Mode().IsRegular() {
		return fmt.Errorf("--companion-dir'da %q yo'q", rel)
	}
	for dir, mode := range map[string]fs.FileMode{p.InstallRoot: 0o755, p.HelperDir: 0o755, p.DataRoot: 0o755, p.HelperData: 0o700} {
		if err := u.secureDir(dir, mode); err != nil {
			return err
		}
	}
	if confirm {
		return u.installConfirmed(companionSrc, out)
	}
	if err := copyBinary(u.Self, u.abs(p.HelperExe)); err != nil {
		return fmt.Errorf("helper nusxalanmadi: %w", err)
	}
	// Manba allaqachon o'rnatilgan Companion papkasi bo'lsa (paket menejeri uni joylagan: `install --companion-dir
	// /opt/netschool/companion`) nusxalamaymiz: copyTree setuid'ni (chrome-sandbox) tashlaydi va paket fayllarini qayta yozadi.
	if !sameDir(companionSrc, u.abs(p.CompanionDir)) {
		staged := u.abs(p.CompanionDir) + ".new"
		if err := os.RemoveAll(staged); err != nil {
			return err
		}
		if err := copyTree(companionSrc, staged, nil); err != nil {
			_ = os.RemoveAll(staged)
			return fmt.Errorf("Companion nusxalanmadi: %w", err)
		}
		if err := swapDir(staged, u.abs(p.CompanionDir)); err != nil {
			return fmt.Errorf("Companion almashtirilmadi: %w", err)
		}
	}
	if _, err := os.Stat(u.abs(p.DeviceJSON)); err != nil {
		fmt.Fprintln(out, "ogohlantirish: qurilma hub'ga ulanmagan (device.json yo'q): keyin enroll'ni ishga tushiring")
	}
	if u.OS == "darwin" {
		return u.installDarwin(out)
	}
	return u.installLinux(out)
}

// checkLinuxExecPaths: ExecStart=/Exec= qo'shtirnoqsiz yoziladi, bo'sh joy yoki `%` (systemd specifier) buzadi.
func (u *Unix) checkLinuxExecPaths() error {
	for _, exe := range []string{u.Paths.HelperExe, u.Paths.CompanionExe} {
		if strings.ContainsAny(exe, " \t%\"\\") {
			return fmt.Errorf("%q: Linux'da yo'lda bo'sh joy, %% yoki qo'shtirnoq bo'lmasligi kerak", exe)
		}
	}
	return nil
}

func (u *Unix) installLinux(out io.Writer) error {
	p := u.Paths
	if err := u.checkLinuxExecPaths(); err != nil {
		return err
	}
	_, statErr := os.Stat(u.abs(systemdUnitPath))
	if err := u.writeSystemFile(systemdUnitPath, SystemdUnit(p.HelperExe)); err != nil {
		return err
	}
	if err := u.writeSystemFile(desktopPath, DesktopEntry(p.CompanionExe)); err != nil {
		return err
	}
	for _, args := range [][]string{{"daemon-reload"}, {"enable", "--now", systemdUnitName}} {
		if err := u.Cmd.Run("systemctl", args...); err != nil {
			return err
		}
	}
	if statErr == nil { // `enable --now` ishlayotgan eski jarayonni yangi binary bilan almashtirmaydi
		if err := u.Cmd.Run("systemctl", "restart", systemdUnitName); err != nil {
			return err
		}
	}
	fmt.Fprintln(out, "NetSchool Helper o'rnatildi (systemd: "+systemdUnitName+")")
	return nil
}

func (u *Unix) installDarwin(out io.Writer) error {
	p := u.Paths
	if err := u.writeSystemFile(daemonPlistPath, LaunchdDaemonPlist(p.HelperExe)); err != nil {
		return err
	}
	if err := u.writeSystemFile(agentPlistPath, LaunchAgentPlist(p.CompanionExe)); err != nil {
		return err
	}
	// Qayta o'rnatishda eski daemon yuklangan bo'lishi mumkin: bootstrap uni rad etardi. Yuklanmagan bo'lsa xato normal.
	_ = u.Cmd.Run("launchctl", "bootout", "system/"+daemonLabel)
	if err := u.Cmd.Run("launchctl", "bootstrap", "system", u.abs(daemonPlistPath)); err != nil {
		return err
	}
	fmt.Fprintln(out, "NetSchool Helper o'rnatildi (launchd: "+daemonLabel+")")
	return nil
}

// renameDir yangi papkani joyiga qo'yadigan rename; testlarda almashtirish xatosini taqlid qilish uchun almashtiriladi.
var renameDir = os.Rename

// dirSwap papkani yangisiga almashtirish qadami: eskisi `old`da saqlanadi, bajarilgan qadamlar bayroqda (qaytarish uchun).
type dirSwap struct {
	dir, staged, old     string
	movedOld, movedStage bool
	// keepAside Companion uchun: eski jarayon (Linux'da Electron relauncher) `.old`dan, qaytarishdan keyin esa yangisi
	// `.new`dan ishlayotgan bo'lishi mumkin, shuning uchun ular o'chirilmaydi; keyingi yangilash/uninstall tozalaydi.
	keepAside bool
}

func (s *dirSwap) apply() error {
	if _, err := os.Lstat(s.dir); err == nil {
		if err := os.Rename(s.dir, s.old); err != nil {
			return fmt.Errorf("%s chetga olinmadi: %w", s.dir, err)
		}
		s.movedOld = true
	}
	if err := renameDir(s.staged, s.dir); err != nil {
		return fmt.Errorf("%s o'rnatilmadi: %w", s.dir, err)
	}
	s.movedStage = true
	return nil
}

// undo apply'ning bajarilgan qadamlarini qaytaradi: yangi papka keepAside bo'lsa `.new`ga chetga olinadi, bo'lmasa
// o'chiriladi; o'rnatilmay qolgan `.new` o'chiriladi.
func (s *dirSwap) undo() error {
	var errs []error
	switch {
	case !s.movedStage:
		errs = append(errs, os.RemoveAll(s.staged))
	case s.keepAside:
		errs = append(errs, os.Rename(s.dir, s.staged))
	default:
		errs = append(errs, os.RemoveAll(s.dir))
	}
	if s.movedOld {
		errs = append(errs, os.Rename(s.old, s.dir))
	}
	return errors.Join(errs...)
}

// installConfirmed o'zini yangilash o'rnatuvchisi (Windows `Install(confirm=true)` bilan bir xil shartnoma): companionSrc
// — ochilgan yangilanish; uning ildizidagi helper va `enroll` Companion katalogiga tushmaydi. Eski helper/Companion
// `*.old` bo'lib yangi helper update-alive'ni yozguncha turadi; xizmat qayta ishga tushganidan keyingi har xatoda
// (va almashtirish xatosida) ular joyiga qaytadi va eski xizmat qayta ishga tushadi.
func (u *Unix) installConfirmed(companionSrc string, out io.Writer) (err error) {
	p := u.Paths
	if u.OS == "linux" {
		if err := u.checkLinuxExecPaths(); err != nil {
			return err
		}
	}
	plan := []*dirSwap{{dir: u.abs(p.HelperDir)}, {dir: u.abs(p.CompanionDir), keepAside: true}}
	for _, s := range plan {
		s.staged, s.old = s.dir+".new", s.dir+".old"
		if err := errors.Join(os.RemoveAll(s.staged), os.RemoveAll(s.old)); err != nil {
			return err
		}
	}
	// Nusxa bosqichida xizmatga tegilmagan: xato bo'lsa faqat `.new` tozalanadi.
	if err := u.stageConfirmed(plan, companionSrc); err != nil {
		for _, s := range plan {
			_ = os.RemoveAll(s.staged)
		}
		return err
	}
	serviceTouched := false
	defer func() {
		if err == nil {
			return
		}
		fmt.Fprintf(out, "ogohlantirish: yangilash bajarilmadi (%v): eski versiya qaytarilmoqda\n", err)
		if serviceTouched && u.OS == "darwin" {
			_ = u.Cmd.Run("launchctl", "bootout", "system/"+daemonLabel) // avval yangi helper to'xtaydi, keyin fayllar qaytadi
		}
		for i := len(plan) - 1; i >= 0; i-- {
			if rerr := plan[i].undo(); rerr != nil {
				fmt.Fprintf(out, "ogohlantirish: %s qaytarilmadi: %v\n", plan[i].dir, rerr)
			}
		}
		if !serviceTouched {
			return
		}
		// shortcut: unit/plist qaytarilmaydi (u layout yo'llaridan hosil bo'ladi, versiyalar orasida o'zgarmaydi);
		// o'zgarsa eski mazmunni saqlab qaytarish kerak.
		if u.OS == "darwin" {
			u.reportRestart(out, u.Cmd.Run("launchctl", "bootstrap", "system", u.abs(daemonPlistPath)))
		} else {
			u.reportRestart(out, u.Cmd.Run("systemctl", "restart", systemdUnitName))
		}
	}()
	for _, s := range plan {
		if err = s.apply(); err != nil {
			return err
		}
	}
	if rerr := os.Remove(u.abs(p.UpdateAlive)); rerr != nil && !errors.Is(rerr, fs.ErrNotExist) {
		return fmt.Errorf("update-alive o'chirilmadi: %w", rerr)
	}
	serviceTouched = true
	if err = u.restartService(); err != nil {
		return err
	}
	wait := u.WaitConfirmed
	if wait == nil {
		wait = waitConfirmed
	}
	if err = wait(u.abs(p.UpdateAlive), out); err != nil {
		return err
	}
	for _, s := range plan {
		if s.keepAside {
			continue
		}
		if rerr := os.RemoveAll(s.old); rerr != nil {
			fmt.Fprintf(out, "ogohlantirish: %s o'chirilmadi: %v\n", s.old, rerr)
		}
	}
	fmt.Fprintln(out, "NetSchool Helper yangilandi va ishga tushdi")
	return nil
}

func (u *Unix) reportRestart(out io.Writer, err error) {
	if err != nil {
		fmt.Fprintf(out, "ogohlantirish: eski xizmat qayta ishga tushmadi: %v\n", err)
		return
	}
	fmt.Fprintln(out, "eski xizmat qayta ishga tushirildi")
}

// stageConfirmed plan[0].staged'ga yangi helper, plan[1].staged'ga yangi Companion nusxasini tayyorlaydi.
func (u *Unix) stageConfirmed(plan []*dirSwap, companionSrc string) error {
	helperName := layout.HelperExeName(u.OS)
	// Mkdir umask'ga bog'liq: 077'da helper katalogi 0700 bo'lib, brauzer native host (o'quvchi sifatida) unga yetolmasdi.
	if err := os.Mkdir(plan[0].staged, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(plan[0].staged, 0o755); err != nil {
		return err
	}
	if err := copyBinary(u.Self, filepath.Join(plan[0].staged, helperName)); err != nil {
		return fmt.Errorf("helper nusxalanmadi: %w", err)
	}
	skip := func(rel string) bool { return rel == helperName || rel == "enroll" }
	if err := copyTree(companionSrc, plan[1].staged, skip); err != nil {
		return fmt.Errorf("Companion nusxalanmadi: %w", err)
	}
	if u.OS == "linux" {
		// copyTree setuid'ni tashlaydi; chrome-sandbox (Electron) root egaligida setuid bo'lishi shart.
		sandbox := filepath.Join(plan[1].staged, "chrome-sandbox")
		if _, err := os.Lstat(sandbox); err == nil {
			return os.Chmod(sandbox, 0o755|fs.ModeSetuid)
		}
	}
	return nil
}

// restartService xizmat fayllarini qayta yozadi va helper'ni yangi binary bilan qayta ishga tushiradi.
func (u *Unix) restartService() error {
	p := u.Paths
	if u.OS == "darwin" {
		if err := u.writeSystemFile(daemonPlistPath, LaunchdDaemonPlist(p.HelperExe)); err != nil {
			return err
		}
		if err := u.writeSystemFile(agentPlistPath, LaunchAgentPlist(p.CompanionExe)); err != nil {
			return err
		}
		_ = u.Cmd.Run("launchctl", "bootout", "system/"+daemonLabel)
		return u.Cmd.Run("launchctl", "bootstrap", "system", u.abs(daemonPlistPath))
	}
	if err := u.writeSystemFile(systemdUnitPath, SystemdUnit(p.HelperExe)); err != nil {
		return err
	}
	if err := u.writeSystemFile(desktopPath, DesktopEntry(p.CompanionExe)); err != nil {
		return err
	}
	if err := u.Cmd.Run("systemctl", "daemon-reload"); err != nil {
		return err
	}
	return u.Cmd.Run("systemctl", "restart", systemdUnitName)
}

// have buyruq tizim papkalarida bormi (testda Unix.Have bilan almashtiriladi).
func (u *Unix) have(name string) bool {
	if u.Have != nil {
		return u.Have(name)
	}
	_, err := syscmd.Resolve(name)
	return err == nil
}

// Uninstall faqat Install va helper-key/set-hub yaratgan fayllarni olib tashlaydi (begona fayllar va Companion
// enrollment'i tegilmaydi). Daemon to'xtamasa holat fayllari (kalit, jurnallar) o'chirilmaydi.
func (u *Unix) Uninstall(out io.Writer) error {
	if err := u.requireRoot(); err != nil {
		return err
	}
	if err := u.checkPaths(); err != nil {
		return err
	}
	p := u.Paths
	var errs []error
	owned := []string{systemdUnitPath, desktopPath}
	if u.OS == "darwin" {
		owned = []string{daemonPlistPath, agentPlistPath}
	}
	if _, err := os.Stat(u.abs(owned[0])); err == nil {
		// Daemon yuklangan bo'lishi mumkin: avval to'xtatiladi (systemd'da xato — to'xtamadi, launchd'da bootout
		// xatosidan keyin daemon hali yuklanganmi tekshiriladi).
		if u.OS == "darwin" {
			// bootout yuklanmagan daemon uchun ham xato beradi: xato bo'lsa daemon haqiqatan yuklanmaganini tekshiramiz.
			if err := u.Cmd.Run("launchctl", "bootout", "system/"+daemonLabel); err != nil {
				if u.Cmd.Run("launchctl", "print", "system/"+daemonLabel) == nil {
					return errors.Join(err, errors.New("daemon to'xtamadi: fayllar o'chirilmadi"))
				}
				fmt.Fprintf(out, "ogohlantirish: daemon yuklanmagan edi: %v\n", err)
			}
		} else if err := u.Cmd.Run("systemctl", "disable", "--now", systemdUnitName); err != nil {
			return errors.Join(err, errors.New("daemon to'xtamadi: fayllar o'chirilmadi"))
		}
	}
	unitRemoved := false
	for _, f := range owned {
		if err := os.Remove(u.abs(f)); err == nil {
			unitRemoved = unitRemoved || f == systemdUnitPath
		} else if !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	if unitRemoved {
		if err := u.Cmd.Run("systemctl", "daemon-reload"); err != nil {
			errs = append(errs, err)
		}
	}
	// Daemon to'xtagan: brauzer siyosati va native host manifestlari (o'chirilgan helper'ga ishora qiladi) olib tashlanadi.
	// Begona macOS plist'i (markersiz, MDM) tegilmaydi.
	if files, err := browser.UnixFiles(u.OS, hub.BaselinePolicy{}, p.HelperExe); err != nil {
		errs = append(errs, err)
	} else {
		for i := range files {
			files[i].Data = nil
		}
		if _, err := browser.ApplyUnix(u.Root, files); err != nil {
			errs = append(errs, err)
		}
	}
	// Linux: NetSchool'ning polkit taqiqi va dconf oboi qulfi ham olinadi (helper yo'q — ularni tiklovchi ham yo'q).
	if u.OS == "linux" {
		run := func(name string, args ...string) (string, error) { return "", u.Cmd.Run(name, args...) }
		errs = append(errs, osrules.RemoveLinux(u.Root, run, u.have))
	}
	for _, d := range []string{p.HelperDir, p.HelperDir + ".new", p.HelperDir + ".old", p.CompanionDir, p.CompanionDir + ".new", p.CompanionDir + ".old", p.UpdateDir} {
		if d == "" {
			continue
		}
		if err := os.RemoveAll(u.abs(d)); err != nil {
			errs = append(errs, err)
		}
	}
	for _, f := range []string{p.HelperKey, p.HelperKeyPending, p.DeviceJSON, p.HubCA, p.Lock, p.PolicyJournal, p.BaselineCache, p.UpdatePending, p.UpdateAlive, p.UpdateLog} {
		if f == "" {
			continue
		}
		if err := os.Remove(u.abs(f)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	if err := clearHubStatus(u.abs(p.DataRoot)); err != nil {
		errs = append(errs, err)
	}
	// Bo'sh papkalargina olib tashlanadi: begona fayl yoki Companion enrollment'i qolsa, papka ham qoladi.
	for _, d := range []string{p.HelperData, p.DataRoot, p.InstallRoot} {
		if err := os.Remove(u.abs(d)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			fmt.Fprintf(out, "saqlab qolindi: %s (boshqa fayllar bor)\n", d)
			break // ota papka ham bo'sh bo'lmaydi
		}
	}
	if len(errs) == 0 {
		fmt.Fprintln(out, "NetSchool Helper olib tashlandi")
	}
	return errors.Join(errs...)
}

// HelperKey (`helper-key`) enroll claim'dan oldin chaqiradi: Windows bilan bir xil shartnoma. rotate=false va
// yaroqli helper.key bor bo'lsa o'sha kalit; aks holda yangi kalit helper.key.pending'ga yoziladi, set-hub uni
// faollashtiradi.
func (u *Unix) HelperKey(token string, rotate bool) (HelperKeyResult, error) {
	if err := u.requireRoot(); err != nil {
		return HelperKeyResult{}, err
	}
	if err := ValidateToken(token); err != nil {
		return HelperKeyResult{}, err
	}
	if err := u.checkPaths(); err != nil {
		return HelperKeyResult{}, err
	}
	p := u.Paths
	if err := u.secureDir(p.DataRoot, 0o755); err != nil {
		return HelperKeyResult{}, err
	}
	if err := u.secureDir(p.HelperData, 0o700); err != nil {
		return HelperKeyResult{}, fmt.Errorf("helper katalogi himoyalanmadi: %w", err)
	}
	var key ed25519.PrivateKey
	if !rotate {
		key, _ = hub.LoadKey(u.abs(p.HelperKey))
	}
	if key == nil {
		pemBytes, k, err := hub.GenerateKeyPEM()
		if err != nil {
			return HelperKeyResult{}, err
		}
		if err := writeFile(u.abs(p.HelperKeyPending), pemBytes, 0o600); err != nil {
			return HelperKeyResult{}, err
		}
		key = k
	} else if err := os.Remove(u.abs(p.HelperKeyPending)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return HelperKeyResult{}, err
	}
	pub, err := hub.EncodePublicKey(key.Public().(ed25519.PublicKey))
	if err != nil {
		return HelperKeyResult{}, err
	}
	return HelperKeyResult{HelperPublicKey: pub, HelperProof: hub.ClaimProof(key, token, pub)}, nil
}

// SetHub (`set-hub`) enroll claim muvaffaqiyatidan keyin: device.json, hub-ca.pem (ca nil — eskisi o'chadi) va
// kutayotgan kalit helper.key'ga aylanadi.
func (u *Unix) SetHub(origin, deviceID string, ca []byte) error {
	if err := u.requireRoot(); err != nil {
		return err
	}
	deviceJSON, err := ValidateHub(origin, deviceID, ca)
	if err != nil {
		return err
	}
	if err := u.checkPaths(); err != nil {
		return err
	}
	p := u.Paths
	if err := u.secureDir(p.DataRoot, 0o755); err != nil {
		return err
	}
	if err := u.secureDir(p.HelperData, 0o700); err != nil {
		return fmt.Errorf("helper katalogi himoyalanmadi: %w", err)
	}
	if _, err := os.Stat(u.abs(p.HelperKeyPending)); err == nil {
		if _, err := hub.LoadKey(u.abs(p.HelperKeyPending)); err != nil {
			return err
		}
		if err := os.Rename(u.abs(p.HelperKeyPending), u.abs(p.HelperKey)); err != nil {
			return fmt.Errorf("helper kaliti o'rnatilmadi: %w", err)
		}
	}
	if _, err := hub.LoadKey(u.abs(p.HelperKey)); err != nil {
		return fmt.Errorf("helper.key yo'q (avval helper-key): %w", err)
	}
	if err := writeFile(u.abs(p.DeviceJSON), deviceJSON, 0o600); err != nil {
		return err
	}
	if ca != nil {
		return writeFile(u.abs(p.HubCA), ca, 0o600)
	}
	if err := os.Remove(u.abs(p.HubCA)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}
