package software

// P2d: Linux (.deb, .rpm) va macOS (.pkg) o'rnatuvchilari. Yuklash, SHA-256 va jurnal Windows bilan bir xil
// (Download); farqi — o'rnatuvchi porti. Hamma buyruq absolut yo'l bilan, qobiqsiz, chegaralangan vaqt bilan va
// toza muhitda ishlaydi; chiqish faqat jurnalga (qisqartirilgan) yoziladi, hub'ga faqat qisqa kod ketadi.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Runner buyruqni bajaradi: stdout va stderr alohida (qisqartirilgan), chiqish kodi. Xato faqat ishga tushmagan
// yoki ctx tugagan (context.DeadlineExceeded/Canceled) holda; noldan farqli chiqish kodi xato emas.
type Runner func(ctx context.Context, env []string, name string, args ...string) (stdout, stderr string, exit int, err error)

// Lookup buyruq nomini tizim papkalaridagi absolut yo'lga aylantiradi (syscmd.Resolve).
type Lookup func(name string) (string, error)

// UnixInstaller Linux/macOS tomoni.
type UnixInstaller interface {
	// Refuse paketni yuklashdan oldin rad etadi (nil — o'tadi): bu OS/menejerda format yoki amal yo'q.
	Refuse(p Package) *Result
	// Run paketni path'dan o'rnatadi yoki o'chiradi. Xato — ctx tugagan yoki qayta urinish mumkin bo'lgan holat.
	Run(ctx context.Context, p Package, path string) (Result, error)
}

// RefuseOnWindows Windows'da faqat MSI va `.nsu` bor: Unix paketi yuklanmasdan rad etiladi. Format yo'q — eski hub,
// MSI hisoblanadi.
func RefuseOnWindows(format string) *Result {
	switch format {
	case "", "msi", "nsu":
		return nil
	}
	return &Result{Outcome: Failed, Code: "format_unsupported"}
}

var formatPattern = regexp.MustCompile(`^[a-z]{2,4}$`)

// ExecuteUnix paketni dir'ga yuklab, SHA-256 bilan tekshirib, ins orqali bajaradi (Execute'ning Unix ko'rinishi).
// Xato (natijasiz) — qayta urinish mumkin. Fayl har holda o'chiriladi.
func ExecuteUnix(ctx context.Context, p Package, dir string, fetch Fetcher, ins UnixInstaller) (Result, error) {
	if !shaPattern.MatchString(p.SHA256) || !formatPattern.MatchString(p.Format) || (p.Type != "install" && p.Type != "uninstall" && p.Type != "update") {
		return Result{}, fmt.Errorf("dastur amali yaroqsiz: %+v", p)
	}
	if p.Type == "update" {
		return Result{Outcome: Failed, Code: "not_supported"}, nil
	}
	if r := ins.Refuse(p); r != nil {
		return *r, nil
	}
	path := filepath.Join(dir, p.SHA256+"."+p.Format)
	defer func() { _ = os.Remove(path) }()
	refused, err := Download(ctx, p, path, fetch)
	if err != nil {
		return Result{}, err
	}
	if refused != nil {
		return *refused, nil
	}
	runCtx, cancel := context.WithTimeout(ctx, RunTimeout)
	defer cancel()
	r, err := ins.Run(runCtx, p, path)
	if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
		return Result{Outcome: Failed, Code: "timeout"}, nil
	}
	return r, err
}

// baseEnv root'da ishlaydigan buyruqlar uchun toza muhit: PATH qat'iy, chiqish tili barqaror.
var baseEnv = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C", "LC_ALL=C"}

const (
	// checkTimeout imzoni tekshirish chegarasi (o'rnatishdan ancha qisqa).
	checkTimeout = 2 * time.Minute
	// logLimit jurnalga yoziladigan buyruq chiqishi uzunligi.
	logLimit = 2048
)

type unix struct {
	run    Runner
	lookup Lookup
	log    func(format string, args ...any)
}

func (u unix) logf(format string, args ...any) {
	if u.log != nil {
		u.log(format, args...)
	}
}

// do buyruqni toza muhitda ishga tushiradi; extra — qo'shimcha muhit o'zgaruvchilari.
func (u unix) do(ctx context.Context, extra []string, tool string, args ...string) (string, string, int, error) {
	path, err := u.lookup(tool)
	if err != nil {
		return "", "", -1, err
	}
	out, errOut, exit, err := u.run(ctx, append(append([]string{}, baseEnv...), extra...), path, args...)
	if !ctxDone(err) && (err != nil || exit != 0) {
		u.logf("%s %s: chiqish kodi %d, xato %v: %s %s", tool, strings.Join(args, " "), exit, err, truncate(out), truncate(errOut))
	}
	// stderr alohida: noshir ogohlantirishi paket nomiga aralashmasin.
	return out, errOut, exit, err
}

func (u unix) has(tool string) bool {
	_, err := u.lookup(tool)
	return err == nil
}

// result buyruq natijasini hub kodiga aylantiradi: ctx xatosi qaytadi (qayta urinish yoki timeout), qolgan
// muvaffaqiyatsizlik — qisqa kod.
func result(exit int, err error, code string) (Result, error) {
	switch {
	case ctxDone(err):
		return Result{}, err
	case err != nil || exit != 0:
		return Result{Outcome: Failed, Code: code}, nil
	}
	return Result{Outcome: Done}, nil
}

func ctxDone(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

func truncate(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > logLimit {
		return s[:logLimit] + "..."
	}
	return s
}

// ---- Linux ----

type linuxInstaller struct{ unix }

// NewLinuxInstaller `.deb` (apt-get) va `.rpm` (dnf, zypper, rpm) o'rnatuvchisi.
func NewLinuxInstaller(run Runner, lookup Lookup, log func(string, ...any)) UnixInstaller {
	return linuxInstaller{unix{run, lookup, log}}
}

var (
	noninteractive = []string{"DEBIAN_FRONTEND=noninteractive"}
	// debName va rpmName — fayldan o'qilgan nom buyruq argumentiga boradi: `-` bilan boshlanmasin, bo'shliq yo'q.
	debName = regexp.MustCompile(`^[a-z0-9][a-z0-9+.-]{0,127}$`)
	rpmName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$`)
)

// debHost apt-get va dpkg-deb bor: Debian oilasi.
func (l linuxInstaller) debHost() bool { return l.has("apt-get") && l.has("dpkg-deb") }

// rpmManager dnf, bo'lmasa zypper; `rpm -U` faqat Debian oilasi belgilari (apt-get, dpkg) umuman yo'q hostda:
// u bog'liqliklarni hal qilmaydi va Debian'ga kelgan .rpm'ni `/`ga yoyib yuborardi. "" — hech biri.
func (l linuxInstaller) rpmManager() string {
	for _, m := range []string{"dnf", "zypper"} {
		if l.has(m) {
			return m
		}
	}
	if l.has("rpm") && !l.has("apt-get") && !l.has("dpkg") && !l.has("dpkg-deb") {
		return "rpm"
	}
	return ""
}

func (l linuxInstaller) Refuse(p Package) *Result {
	ok := false
	switch p.Format {
	case "deb":
		// Rpm oilasi hostida tasodifan dpkg bo'lsa ham .deb o'rnatilmaydi: apt-get ham kerak.
		ok = l.debHost()
	case "rpm":
		ok = l.rpmManager() != ""
	}
	if !ok {
		return &Result{Outcome: Failed, Code: "format_unsupported"}
	}
	return nil
}

// aptInstallArgs: dpkg qulfini kutadi (unattended-upgrades bilan to'qnashmasin), hech narsani o'chirmaydi,
// konfig so'rovlarida eskisini saqlaydi (interaktiv so'rov bo'lmaydi).
var aptInstallArgs = []string{"install", "-y", "--no-remove", "-o", "DPkg::Lock::Timeout=300",
	"-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"}

func (l linuxInstaller) Run(ctx context.Context, p Package, path string) (Result, error) {
	if p.Type == "uninstall" {
		return l.uninstall(ctx, p.Format, path)
	}
	var exit int
	var err error
	switch m := l.rpmManager(); {
	case p.Format == "deb":
		_, _, exit, err = l.do(ctx, noninteractive, "apt-get", append(aptInstallArgs, path)...)
	case m == "dnf":
		_, _, exit, err = l.do(ctx, nil, "dnf", "install", "-y", path)
	case m == "zypper":
		_, _, exit, err = l.do(ctx, nil, "zypper", "--non-interactive", "install", path)
	case m == "rpm":
		_, _, exit, err = l.do(ctx, nil, "rpm", "-U", path)
	default:
		return Result{Outcome: Failed, Code: "format_unsupported"}, nil
	}
	return result(exit, err, "install_failed")
}

// uninstall paket nomini fayldan o'qiydi (hub nom yubormaydi), o'rnatilganini tekshiradi va o'chiradi.
func (l linuxInstaller) uninstall(ctx context.Context, format, path string) (Result, error) {
	deb := format == "deb"
	pattern := rpmName
	// Imzo/digest tekshirilmaydi: nomni o'qish uchun (kalit import qilinmagan imzoli rpm ham o'qiladi); ishonch — sha256.
	read := []string{"rpm", "-qp", "--nosignature", "--nodigest", "--qf", "%{NAME}", path}
	if deb {
		pattern, read = debName, []string{"dpkg-deb", "-f", path, "Package"}
	}
	out, _, exit, err := l.do(ctx, nil, read[0], read[1:]...)
	name := strings.TrimSpace(out)
	switch {
	case ctxDone(err):
		return Result{}, err
	case err != nil || exit != 0 || !pattern.MatchString(name):
		return Result{Outcome: Failed, Code: "package_unreadable"}, nil
	}

	check := []string{"rpm", "-q", name}
	if deb {
		check = []string{"dpkg-query", "-W", "-f=${db:Status-Status}", name}
	}
	out, diagnostic, exit, err := l.do(ctx, nil, check[0], check[1:]...)
	if err != nil {
		return result(exit, err, "uninstall_failed")
	}
	out, diagnostic = strings.TrimSpace(out), strings.TrimSpace(diagnostic)
	missing := Result{Outcome: Done, Code: "not_installed"}
	if exit != 0 {
		// rpm baza xatosida ham 1 qaytaradi. Faqat shu paketga oid aniq javob qabul qilinadi (LC_ALL=C).
		if exit == 1 && ((deb && out == "" && diagnostic == "dpkg-query: no packages found matching "+name) ||
			(!deb && out == "package "+name+" is not installed" && diagnostic == "")) {
			return missing, nil
		}
		return Result{Outcome: Failed, Code: "uninstall_failed"}, nil
	}
	if deb {
		switch out {
		case "not-installed", "config-files":
			return missing, nil
		case "installed", "unpacked", "half-installed", "half-configured", "triggers-awaited", "triggers-pending":
		default:
			return Result{Outcome: Failed, Code: "uninstall_failed"}, nil
		}
	}

	switch m := l.rpmManager(); {
	case deb:
		_, _, exit, err = l.do(ctx, noninteractive, "apt-get", "remove", "-y", name)
	case m == "dnf":
		_, _, exit, err = l.do(ctx, nil, "dnf", "remove", "-y", name)
	case m == "zypper":
		_, _, exit, err = l.do(ctx, nil, "zypper", "--non-interactive", "remove", name)
	default:
		_, _, exit, err = l.do(ctx, nil, "rpm", "-e", name)
	}
	return result(exit, err, "uninstall_failed")
}

// ---- macOS ----

type darwinInstaller struct{ unix }

// NewDarwinInstaller `.pkg` o'rnatuvchisi: faqat Apple ishongan Developer ID Installer imzosi bilan.
func NewDarwinInstaller(run Runner, lookup Lookup, log func(string, ...any)) UnixInstaller {
	return darwinInstaller{unix{run, lookup, log}}
}

func (d darwinInstaller) Refuse(p Package) *Result {
	switch {
	case p.Format != "pkg" || !d.has("installer") || !d.has("pkgutil"):
		return &Result{Outcome: Failed, Code: "format_unsupported"}
	case p.Type == "uninstall":
		// `.pkg`'da standart o'chirish usuli yo'q; yangilash — yangi `.pkg` o'rnatish.
		return &Result{Outcome: Failed, Code: "unsupported_os"}
	}
	return nil
}

func (d darwinInstaller) Run(ctx context.Context, _ Package, path string) (Result, error) {
	checkCtx, cancel := context.WithTimeout(ctx, checkTimeout)
	out, _, exit, err := d.do(checkCtx, nil, "pkgutil", "--check-signature", path)
	cancel()
	switch {
	case ctx.Err() != nil:
		return Result{}, ctx.Err()
	case err != nil:
		// Tekshiruv tugamadi (osilib qoldi yoki ishga tushmadi): imzo yomon degani emas, lekin o'rnatilmaydi.
		return Result{Outcome: Failed, Code: "signature_check_failed"}, nil
	case exit != 0 || !developerIDInstaller(out):
		return Result{Outcome: Failed, Code: "untrusted_publisher"}, nil
	}
	_, _, exit, err = d.do(ctx, nil, "installer", "-pkg", path, "-target", "/")
	return result(exit, err, "install_failed")
}

const appleDistribution = "Status: signed by a developer certificate issued by Apple for distribution"

var chainEntry = regexp.MustCompile(`^(\d+)\. (.+)$`)

// developerIDInstaller `pkgutil --check-signature` chiqishini qat'iy joylariga bog'lab tekshiradi (sertifikat
// nomi — imzolovchi nazoratidagi matn va ichiga qator qo'shishi mumkin, shuning uchun "istalgan joyda satr bor"
// yetmaydi):
//   - birinchi bo'sh bo'lmagan satr `Package "...":`, ikkinchisi aynan Apple Developer ID holati;
//   - `Certificate Chain:` bitta, undan keyingi raqamlangan yozuvlar 1, 2, 3... ketma-ket;
//   - birinchisi `Developer ID Installer: ...`, oxirgisi aynan `Apple Root CA`.
//
// Nom ichiga qo'shilgan soxta yozuv raqamlashni buzadi va rad etiladi.
func developerIDInstaller(out string) bool {
	var lines []string
	for _, l := range strings.Split(out, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) < 3 || !strings.HasPrefix(lines[0], `Package "`) || !strings.HasSuffix(lines[0], `":`) || lines[1] != appleDistribution {
		return false
	}
	chain := -1
	for i, l := range lines {
		if l == "Certificate Chain:" {
			if chain >= 0 {
				return false
			}
			chain = i
		}
	}
	if chain < 0 {
		return false
	}
	var names []string
	for _, l := range lines[chain+1:] {
		if m := chainEntry.FindStringSubmatch(l); m != nil {
			if n, _ := strconv.Atoi(m[1]); n != len(names)+1 {
				return false
			}
			names = append(names, m[2])
		}
	}
	return len(names) >= 2 && strings.HasPrefix(names[0], "Developer ID Installer:") && names[len(names)-1] == "Apple Root CA"
}
