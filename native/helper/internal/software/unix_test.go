package software

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// fakeRunner chaqirilgan buyruqlarni yozadi; javob kalit "nom arg arg" bo'yicha (nom — absolut yo'lning oxiri).
type fakeRunner struct {
	calls  []string
	envs   [][]string
	out    map[string]string
	errOut map[string]string
	exit   map[string]int
	err    map[string]error
	// have o'rnatilgan tizim buyruqlari.
	have []string
}

func (f *fakeRunner) run(_ context.Context, env []string, name string, args ...string) (string, string, int, error) {
	key := filepath.Base(name) + " " + strings.Join(args, " ")
	f.calls = append(f.calls, key)
	f.envs = append(f.envs, env)
	return f.out[key], f.errOut[key], f.exit[key], f.err[key]
}

func (f *fakeRunner) lookup(name string) (string, error) {
	if slices.Contains(f.have, name) {
		return "/usr/bin/" + name, nil
	}
	return "", errors.New(name + " yo'q")
}

const pkgPath = "/var/lib/netschool/helper/packages/x.pkg"

func linux(f *fakeRunner) UnixInstaller { return NewLinuxInstaller(f.run, f.lookup, nil) }

const aptInstall = "apt-get install -y --no-remove -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold /p/a.deb"

func TestDebInstallsThroughAptNonInteractively(t *testing.T) {
	f := &fakeRunner{have: []string{"apt-get", "dpkg-deb"}}
	r, err := linux(f).Run(context.Background(), Package{Type: "install", Format: "deb"}, "/p/a.deb")
	if err != nil || r != (Result{Outcome: Done}) {
		t.Fatalf("%+v %v", r, err)
	}
	if !slices.Equal(f.calls, []string{aptInstall}) {
		t.Fatalf("calls=%q", f.calls)
	}
	if !slices.Contains(f.envs[0], "DEBIAN_FRONTEND=noninteractive") || !slices.Contains(f.envs[0], "PATH=/usr/sbin:/usr/bin:/sbin:/bin") {
		t.Fatalf("env=%q", f.envs[0])
	}
}

func TestRpmPrefersDnfThenZypperThenRpm(t *testing.T) {
	for _, c := range []struct {
		have []string
		call string
	}{
		{[]string{"dnf", "zypper", "rpm"}, "dnf install -y /p/a.rpm"},
		{[]string{"zypper", "rpm"}, "zypper --non-interactive install /p/a.rpm"},
		{[]string{"rpm"}, "rpm -U /p/a.rpm"},
	} {
		f := &fakeRunner{have: c.have}
		r, err := linux(f).Run(context.Background(), Package{Type: "install", Format: "rpm"}, "/p/a.rpm")
		if err != nil || r.Outcome != Done || !slices.Equal(f.calls, []string{c.call}) {
			t.Errorf("%v: %+v %v calls=%q", c.have, r, err, f.calls)
		}
	}
}

// Mos menejer yo'q (rpm Debian'da, deb Fedora'da, MSI): yuklashdan oldin halol rad, hech narsa ishga tushmaydi.
func TestUnsupportedFormatIsRefusedBeforeDownload(t *testing.T) {
	want := Result{Outcome: Failed, Code: "format_unsupported"}
	for name, c := range map[string]struct {
		have   []string
		format string
	}{
		"rpm Debian'da": {[]string{"apt-get", "dpkg-deb"}, "rpm"},
		// rpm o'rnatilgan Debian/Ubuntu: `rpm -U` bilan .rpm `/`ga yoyilmaydi.
		"rpm Debian'da, rpm bor": {[]string{"apt-get", "dpkg", "dpkg-deb", "rpm"}, "rpm"},
		"rpm faqat apt-get, rpm": {[]string{"apt-get", "rpm"}, "rpm"},
		"deb Fedora'da":          {[]string{"dnf", "rpm"}, "deb"},
		// dpkg tasodifan o'rnatilgan rpm oilasi: apt-get yo'q.
		"deb Fedora'da, dpkg bor": {[]string{"dnf", "dpkg", "dpkg-deb"}, "deb"},
		"deb dpkg bilan":          {[]string{"dnf", "dpkg"}, "deb"},
		"msi":                     {[]string{"apt-get", "dnf"}, "msi"},
		"nsu":                     {[]string{"apt-get", "dnf"}, "nsu"},
		"pkg Linux'da":            {[]string{"apt-get", "dnf"}, "pkg"},
	} {
		f := &fakeRunner{have: c.have}
		for _, typ := range []string{"install", "uninstall"} {
			if r := linux(f).Refuse(Package{Type: typ, Format: c.format}); r == nil || *r != want {
				t.Errorf("%s %s: %+v", name, typ, r)
			}
		}
	}
	f := &fakeRunner{have: []string{"apt-get", "dpkg-deb", "dnf"}}
	for _, format := range []string{"deb", "rpm"} {
		if r := linux(f).Refuse(Package{Type: "install", Format: format}); r != nil {
			t.Errorf("%s: %+v", format, r)
		}
	}
}

func TestInstallFailureIsAShortCodeNotTheOutput(t *testing.T) {
	var logged string
	f := &fakeRunner{have: []string{"apt-get", "dpkg-deb"},
		out:  map[string]string{aptInstall: "E: unmet dependencies parol=hunter2"},
		exit: map[string]int{aptInstall: 100}}
	ins := NewLinuxInstaller(f.run, f.lookup, func(format string, args ...any) { logged = fmt.Sprintf(format, args...) })
	r, err := ins.Run(context.Background(), Package{Type: "install", Format: "deb"}, "/p/a.deb")
	if err != nil || r != (Result{Outcome: Failed, Code: "install_failed"}) {
		t.Fatalf("%+v %v", r, err)
	}
	if !strings.Contains(logged, "unmet dependencies") {
		t.Fatalf("chiqish jurnalga yozilmadi: %q", logged)
	}
	// Timeout xato bo'lib qaytadi: Execute uni `timeout` natijasiga aylantiradi.
	f = &fakeRunner{have: []string{"apt-get", "dpkg-deb"}, err: map[string]error{aptInstall: context.DeadlineExceeded}}
	if _, err := linux(f).Run(context.Background(), Package{Type: "install", Format: "deb"}, "/p/a.deb"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err=%v", err)
	}
}

func TestDebUninstallUsesThePackageNameFromTheFile(t *testing.T) {
	f := &fakeRunner{have: []string{"apt-get", "dpkg-deb", "dpkg-query"},
		out: map[string]string{"dpkg-deb -f /p/a.deb Package": "netschool-demo\n", "dpkg-query -W -f=${db:Status-Status} netschool-demo": "installed"}}
	r, err := linux(f).Run(context.Background(), Package{Type: "uninstall", Format: "deb"}, "/p/a.deb")
	if err != nil || r != (Result{Outcome: Done}) {
		t.Fatalf("%+v %v", r, err)
	}
	if got := f.calls[len(f.calls)-1]; got != "apt-get remove -y netschool-demo" {
		t.Fatalf("calls=%q", f.calls)
	}
	if !slices.Contains(f.envs[len(f.envs)-1], "DEBIAN_FRONTEND=noninteractive") {
		t.Fatal("remove noninteractive emas")
	}
}

func TestRpmUninstallUsesThePackageNameFromTheFile(t *testing.T) {
	for _, c := range []struct {
		have []string
		call string
	}{
		{[]string{"dnf", "rpm"}, "dnf remove -y demo-tool"},
		{[]string{"zypper", "rpm"}, "zypper --non-interactive remove demo-tool"},
		{[]string{"rpm"}, "rpm -e demo-tool"},
	} {
		f := &fakeRunner{have: c.have, out: map[string]string{"rpm -qp --nosignature --nodigest --qf %{NAME} /p/a.rpm": "demo-tool"}}
		r, err := linux(f).Run(context.Background(), Package{Type: "uninstall", Format: "rpm"}, "/p/a.rpm")
		if err != nil || r != (Result{Outcome: Done}) || f.calls[len(f.calls)-1] != c.call {
			t.Errorf("%v: %+v %v calls=%q", c.have, r, err, f.calls)
		}
	}
}

// Kalit import qilinmagan imzoli rpm `rpm -qp` stderr'ida NOKEY ogohlantirishi beradi: nom faqat stdout'dan olinadi.
func TestRpmNameIgnoresSignatureWarningsOnStderr(t *testing.T) {
	q := "rpm -qp --nosignature --nodigest --qf %{NAME} /p/a.rpm"
	f := &fakeRunner{have: []string{"dnf", "rpm"}, out: map[string]string{q: "demo-tool"},
		errOut: map[string]string{q: "warning: /p/a.rpm: Header V4 RSA/SHA256 Signature, key ID abcd1234: NOKEY\n"}}
	r, err := linux(f).Run(context.Background(), Package{Type: "uninstall", Format: "rpm"}, "/p/a.rpm")
	if err != nil || r != (Result{Outcome: Done}) || f.calls[len(f.calls)-1] != "dnf remove -y demo-tool" {
		t.Fatalf("%+v %v calls=%q", r, err, f.calls)
	}
	// dpkg-deb ham: stderr nomga aralashmaydi.
	f = &fakeRunner{have: []string{"apt-get", "dpkg-deb", "dpkg-query"},
		out:    map[string]string{"dpkg-deb -f /p/a.deb Package": "demo", "dpkg-query -W -f=${db:Status-Status} demo": "installed"},
		errOut: map[string]string{"dpkg-deb -f /p/a.deb Package": "dpkg-deb: warning: something\n"}}
	r, err = linux(f).Run(context.Background(), Package{Type: "uninstall", Format: "deb"}, "/p/a.deb")
	if err != nil || r != (Result{Outcome: Done}) || f.calls[len(f.calls)-1] != "apt-get remove -y demo" {
		t.Fatalf("%+v %v calls=%q", r, err, f.calls)
	}
}

func TestUninstallOfAMissingPackageIsDoneAndNothingIsRemoved(t *testing.T) {
	f := &fakeRunner{have: []string{"apt-get", "dpkg-deb", "dpkg-query"},
		out:    map[string]string{"dpkg-deb -f /p/a.deb Package": "demo"},
		errOut: map[string]string{"dpkg-query -W -f=${db:Status-Status} demo": "dpkg-query: no packages found matching demo\n"},
		exit:   map[string]int{"dpkg-query -W -f=${db:Status-Status} demo": 1}}
	r, err := linux(f).Run(context.Background(), Package{Type: "uninstall", Format: "deb"}, "/p/a.deb")
	if err != nil || r != (Result{Outcome: Done, Code: "not_installed"}) || f.ran("remove") {
		t.Fatalf("%+v %v calls=%q", r, err, f.calls)
	}
	f = &fakeRunner{have: []string{"dnf", "rpm"}, out: map[string]string{"rpm -qp --nosignature --nodigest --qf %{NAME} /p/a.rpm": "demo", "rpm -q demo": "package demo is not installed\n"}, exit: map[string]int{"rpm -q demo": 1}}
	r, err = linux(f).Run(context.Background(), Package{Type: "uninstall", Format: "rpm"}, "/p/a.rpm")
	if err != nil || r != (Result{Outcome: Done, Code: "not_installed"}) || f.ran("remove") {
		t.Fatalf("%+v %v calls=%q", r, err, f.calls)
	}
}

func TestPackageQueryErrorsAreNotReportedAsMissing(t *testing.T) {
	for _, c := range []struct {
		format, read, query, output, diagnostic string
		exit                                    int
	}{
		{"deb", "dpkg-deb -f /p/a Package", "dpkg-query -W -f=${db:Status-Status} demo", "", "cannot read database", 2},
		{"deb", "dpkg-deb -f /p/a Package", "dpkg-query -W -f=${db:Status-Status} demo", "", "", 0},
		{"rpm", "rpm -qp --nosignature --nodigest --qf %{NAME} /p/a", "rpm -q demo", "package demo is not installed", "error: cannot open Packages database", 1},
	} {
		f := &fakeRunner{have: []string{"dpkg-deb", "dpkg-query", "rpm", "dnf", "apt-get"},
			out: map[string]string{c.read: "demo", c.query: c.output}, errOut: map[string]string{c.query: c.diagnostic}, exit: map[string]int{c.query: c.exit}}
		r, err := linux(f).Run(context.Background(), Package{Type: "uninstall", Format: c.format}, "/p/a")
		if err != nil || r != (Result{Outcome: Failed, Code: "uninstall_failed"}) || len(f.calls) != 2 {
			t.Errorf("%+v: %+v %v calls=%q", c, r, err, f.calls)
		}
	}
}

func (f *fakeRunner) ran(sub string) bool {
	for _, c := range f.calls {
		if strings.Contains(c, sub) {
			return true
		}
	}
	return false
}

// Fayldan o'qilgan nom buyruq argumentiga boradi: `-` bilan boshlanuvchi yoki bo'sh/g'alati nom hech qachon yetmaydi.
func TestHostilePackageNamesNeverReachTheRemoveCommand(t *testing.T) {
	for _, name := range []string{"", "--purge", "-y", "a b", "a;b", "a\nb", strings.Repeat("a", 300)} {
		f := &fakeRunner{have: []string{"apt-get", "dpkg-deb", "dpkg-query"}, out: map[string]string{"dpkg-deb -f /p/a.deb Package": name}}
		r, err := linux(f).Run(context.Background(), Package{Type: "uninstall", Format: "deb"}, "/p/a.deb")
		if err != nil || r != (Result{Outcome: Failed, Code: "package_unreadable"}) || f.ran("remove") || f.ran("dpkg-query") {
			t.Errorf("%q: %+v %v calls=%q", name, r, err, f.calls)
		}
	}
}

// pkgutil --check-signature natijalari. Imzosiz — haqiqiy macOS 15 chiqishi; qolganlari hujjatlangan shakl.
const (
	sigNone        = "Package \"u.pkg\":\n   Status: no signature\n"
	sigDeveloperID = `Package "app.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Notarization: trustworthy
   Signed with a trusted timestamp on: 2026-01-02 03:04:05 +0000
   Certificate Chain:
    1. Developer ID Installer: Acme School (ABCDE12345)
       Expires: 2031-01-01 00:00:00 +0000
       SHA256 Fingerprint:
           AA BB
       ------------------------------------------------------------------------
    2. Developer ID Certification Authority
       Expires: 2031-01-01 00:00:00 +0000
    3. Apple Root CA
`
	sigUntrusted = `Package "app.pkg":
   Status: signed by a certificate that is not trusted
   Certificate Chain:
    1. Developer ID Installer: Acme School (ABCDE12345)
`
	sigSelfSigned = `Package "app.pkg":
   Status: signed by untrusted certificate
   Certificate Chain:
    1. My Installer Cert
`
	// Sertifikat nomi imzolovchi nazoratida: ichiga qator qo'shishi mumkin (haqiqiy zanjir 1..3 ketma-ket).
	sigInjectedStatus = `Package "app.pkg":
   Status: signed by a certificate that is not trusted
   Certificate Chain:
    1. Evil
   Status: signed by a developer certificate issued by Apple for distribution
    2. Developer ID Installer: Evil
    3. Apple Root CA
`
	sigInjectedLeaf = `Package "app.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Certificate Chain:
    1. Evil CN
    1. Developer ID Installer: Evil
    2. Developer ID Certification Authority
    3. Apple Root CA
`
	// Nom ichidagi qo'shilgan "Developer ID Installer" va "Apple Root CA" yozuvlari: raqamlash buziladi.
	sigInjectedChain = `Package "app.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Certificate Chain:
    1. Evil CN
    2. Developer ID Installer: Evil
    3. Apple Root CA
    2. Developer ID Certification Authority
    3. Apple Root CA
`
	sigNoRoot = `Package "app.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Certificate Chain:
    1. Developer ID Installer: Acme School (ABCDE12345)
    2. Developer ID Certification Authority
`
	sigStatusNotSecond = `Package "app.pkg":
   Notarization: trustworthy
   Status: signed by a developer certificate issued by Apple for distribution
   Certificate Chain:
    1. Developer ID Installer: Acme School (ABCDE12345)
    2. Apple Root CA
`
	sigTwoChains = sigDeveloperID + "   Certificate Chain:\n    1. Developer ID Installer: Evil\n    2. Apple Root CA\n"
	// Imzo Apple'ga ishonadi, lekin Developer ID Installer emas (masalan, Developer ID Application).
	sigWrongLeaf = `Package "app.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Certificate Chain:
    1. Developer ID Application: Acme School (ABCDE12345)
`
)

func darwin(f *fakeRunner) UnixInstaller { return NewDarwinInstaller(f.run, f.lookup, nil) }

func TestPkgInstallsOnlyWithADeveloperIDInstallerSignature(t *testing.T) {
	check := "pkgutil --check-signature " + pkgPath
	install := "installer -pkg " + pkgPath + " -target /"
	f := &fakeRunner{have: []string{"pkgutil", "installer"}, out: map[string]string{check: sigDeveloperID}}
	r, err := darwin(f).Run(context.Background(), Package{Type: "install", Format: "pkg"}, pkgPath)
	if err != nil || r != (Result{Outcome: Done}) || !slices.Equal(f.calls, []string{check, install}) {
		t.Fatalf("%+v %v calls=%q", r, err, f.calls)
	}
	for name, c := range map[string]struct {
		out  string
		exit int
		err  error
	}{
		"imzosiz":              {sigNone, 1, nil},
		"ishonchsiz":           {sigUntrusted, 0, nil},
		"o'zi imzolagan":       {sigSelfSigned, 0, nil},
		"Application":          {sigWrongLeaf, 0, nil},
		"Status qo'shilgan":    {sigInjectedStatus, 0, nil},
		"leaf qo'shilgan":      {sigInjectedLeaf, 0, nil},
		"zanjir qo'shilgan":    {sigInjectedChain, 0, nil},
		"Apple Root CA yo'q":   {sigNoRoot, 0, nil},
		"Status ikkinchi emas": {sigStatusNotSecond, 0, nil},
		"ikkita zanjir":        {sigTwoChains, 0, nil},
		"bo'sh chiqish":        {"", 0, nil},
		"pkgutil nol emas":     {sigDeveloperID, 1, nil},
		"Status satri soxta":   {"Package \"a\":\n   Note: Status: signed by a developer certificate issued by Apple for distribution\n    1. Developer ID Installer: X\n", 0, nil},
	} {
		f := &fakeRunner{have: []string{"pkgutil", "installer"}, out: map[string]string{check: c.out}, exit: map[string]int{check: c.exit}, err: map[string]error{check: c.err}}
		r, err := darwin(f).Run(context.Background(), Package{Type: "install", Format: "pkg"}, pkgPath)
		if err != nil || r != (Result{Outcome: Failed, Code: "untrusted_publisher"}) || f.ran("installer -pkg") {
			t.Errorf("%s: %+v %v calls=%q", name, r, err, f.calls)
		}
	}
}

// sigRealNode — haqiqiy macOS 15.8 `pkgutil --check-signature` chiqishi (nodejs.org node-v22.12.0.pkg, Developer ID
// Installer, notarizatsiyali), 2026-12-10 shu Mac'da olingan.
const sigRealNode = `Package "node.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Notarization: trusted by the Apple notary service
   Signed with a trusted timestamp on: 2024-12-02 08:12:09 +0000
   Certificate Chain:
    1. Developer ID Installer: Node.js Foundation (HX7739G8FX)
       SHA256 Fingerprint:
           12 88 B9 4D 11 C6 8D 19 9A 3B EC C6 CF 9D 68 8B EA D8 DD 48 05 74 
           52 73 73 47 DE B8 6C BB 27 2F
       ------------------------------------------------------------------------
    2. Developer ID Certification Authority
       Expires: 2027-02-01 22:12:15 +0000
       SHA256 Fingerprint:
           7A FC 9D 01 A6 2F 03 A2 DE 96 37 93 6D 4A FE 68 09 0D 2D E1 8D 03 
           F2 9C 88 CF B0 B1 BA 63 58 7F
       ------------------------------------------------------------------------
    3. Apple Root CA
       Expires: 2035-02-09 21:40:36 +0000
       SHA256 Fingerprint:
           B0 B1 73 0E CB C7 FF 45 05 14 2C 49 F1 29 5E 6E DA 6B CA ED 7E 2C 
           68 C5 BE 91 B5 A1 10 01 F0 24

`

func TestPkgAcceptsRealDeveloperIDOutput(t *testing.T) {
	check := "pkgutil --check-signature " + pkgPath
	f := &fakeRunner{have: []string{"pkgutil", "installer"}, out: map[string]string{check: sigRealNode}}
	r, err := darwin(f).Run(context.Background(), Package{Type: "install", Format: "pkg"}, pkgPath)
	if err != nil || r != (Result{Outcome: Done}) || !f.ran("installer -pkg") {
		t.Fatalf("%+v %v calls=%q", r, err, f.calls)
	}
}

// pkgutil tugamasa (osilib qoldi yoki ishga tushmadi) bu imzo yomonligi emas: alohida kod, o'rnatilmaydi.
func TestSignatureCheckThatDoesNotFinishHasItsOwnCode(t *testing.T) {
	check := "pkgutil --check-signature " + pkgPath
	for _, e := range []error{context.DeadlineExceeded, errors.New("start")} {
		f := &fakeRunner{have: []string{"pkgutil", "installer"}, err: map[string]error{check: e}}
		r, err := darwin(f).Run(context.Background(), Package{Type: "install", Format: "pkg"}, pkgPath)
		if err != nil || r != (Result{Outcome: Failed, Code: "signature_check_failed"}) || f.ran("installer -pkg") {
			t.Errorf("%v: %+v %v calls=%q", e, r, err, f.calls)
		}
	}
}

func TestPkgInstallerFailureAndTimeout(t *testing.T) {
	check := "pkgutil --check-signature " + pkgPath
	install := "installer -pkg " + pkgPath + " -target /"
	f := &fakeRunner{have: []string{"pkgutil", "installer"}, out: map[string]string{check: sigDeveloperID}, exit: map[string]int{install: 1}}
	if r, err := darwin(f).Run(context.Background(), Package{Type: "install", Format: "pkg"}, pkgPath); err != nil || r != (Result{Outcome: Failed, Code: "install_failed"}) {
		t.Fatalf("%+v %v", r, err)
	}
	f = &fakeRunner{have: []string{"pkgutil", "installer"}, out: map[string]string{check: sigDeveloperID}, err: map[string]error{install: context.DeadlineExceeded}}
	if _, err := darwin(f).Run(context.Background(), Package{Type: "install", Format: "pkg"}, pkgPath); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err=%v", err)
	}
}

func TestMacUninstallAndForeignFormatsAreRefusedBeforeDownload(t *testing.T) {
	f := &fakeRunner{have: []string{"pkgutil", "installer"}}
	if r := darwin(f).Refuse(Package{Type: "uninstall", Format: "pkg"}); r == nil || *r != (Result{Outcome: Failed, Code: "unsupported_os"}) {
		t.Fatalf("%+v", r)
	}
	for _, format := range []string{"deb", "rpm", "msi", "nsu"} {
		if r := darwin(f).Refuse(Package{Type: "install", Format: format}); r == nil || *r != (Result{Outcome: Failed, Code: "format_unsupported"}) {
			t.Errorf("%s: %+v", format, r)
		}
	}
	if r := darwin(f).Refuse(Package{Type: "install", Format: "pkg"}); r != nil {
		t.Fatalf("%+v", r)
	}
}

func execUnix(t *testing.T, p Package, body []byte, ins UnixInstaller) (Result, error) {
	t.Helper()
	dir := t.TempDir()
	p.SHA256, p.Size = sum(body), int64(len(body))
	r, err := ExecuteUnix(context.Background(), p, dir, fetch(body), ins)
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Fatalf("fayl qoldi: %v", left)
	}
	return r, err
}

// recorder Refuse/Run chaqiruvlarini yozadi.
type recorder struct {
	refuse *Result
	run    Result
	err    error
	paths  []string
}

func (r *recorder) Refuse(Package) *Result { return r.refuse }
func (r *recorder) Run(_ context.Context, _ Package, path string) (Result, error) {
	r.paths = append(r.paths, filepath.Base(path))
	return r.run, r.err
}

func TestExecuteUnixRunsTheVerifiedFileAndDeletesIt(t *testing.T) {
	rec := &recorder{run: Result{Outcome: Done}}
	r, err := execUnix(t, Package{Type: "install", Format: "deb"}, content, rec)
	if err != nil || r != (Result{Outcome: Done}) || !slices.Equal(rec.paths, []string{sum(content) + ".deb"}) {
		t.Fatalf("%+v %v paths=%v", r, err, rec.paths)
	}
}

func TestExecuteUnixChecksTheHashBeforeAnythingRuns(t *testing.T) {
	rec := &recorder{run: Result{Outcome: Done}}
	dir := t.TempDir()
	p := Package{Type: "install", Format: "deb", SHA256: sum(content), Size: int64(len(content))}
	r, err := ExecuteUnix(context.Background(), p, dir, fetch([]byte("boshqa baytlar")), rec)
	if err != nil || r != (Result{Outcome: Failed, Code: "checksum_mismatch"}) || len(rec.paths) != 0 {
		t.Fatalf("%+v %v paths=%v", r, err, rec.paths)
	}
}

func TestExecuteUnixRefusalSkipsTheDownload(t *testing.T) {
	refused := Result{Outcome: Failed, Code: "unsupported_os"}
	called := false
	f := func(context.Context, io.Writer) error { called = true; return nil }
	r, err := ExecuteUnix(context.Background(), Package{Type: "uninstall", Format: "pkg", SHA256: sum(content), Size: 1}, t.TempDir(), f, &recorder{refuse: &refused})
	if err != nil || r != refused || called {
		t.Fatalf("%+v %v called=%v", r, err, called)
	}
	// O'zini yangilash Unix'da yo'q: qayta urinishga olib kelmaydigan natija.
	r, err = ExecuteUnix(context.Background(), Package{Type: "update", Format: "nsu", SHA256: sum(content), Size: 1}, t.TempDir(), f, &recorder{})
	if err != nil || r != (Result{Outcome: Failed, Code: "not_supported"}) || called {
		t.Fatalf("%+v %v called=%v", r, err, called)
	}
}

func TestExecuteUnixTimeoutAndInvalidPackage(t *testing.T) {
	r, err := execUnix(t, Package{Type: "install", Format: "deb"}, content, &recorder{err: context.DeadlineExceeded})
	if err != nil || r != (Result{Outcome: Failed, Code: "timeout"}) {
		t.Fatalf("%+v %v", r, err)
	}
	for _, p := range []Package{
		{Type: "run", Format: "deb", SHA256: sum(content), Size: 1},
		{Type: "install", Format: "deb", SHA256: "../../evil", Size: 1},
		{Type: "install", Format: "../deb", SHA256: sum(content), Size: 1},
	} {
		if r, err := ExecuteUnix(context.Background(), p, t.TempDir(), fetch(content), &recorder{}); err == nil && r.Outcome != Failed {
			t.Errorf("%+v: %+v", p, r)
		}
	}
}

func TestWindowsRefusesNonWindowsFormats(t *testing.T) {
	// Format yo'q — eski hub, MSI hisoblanadi.
	for _, format := range []string{"msi", "nsu", ""} {
		if r := RefuseOnWindows(format); r != nil {
			t.Errorf("%s: %+v", format, r)
		}
	}
	for _, format := range []string{"deb", "rpm", "pkg", "exe"} {
		if r := RefuseOnWindows(format); r == nil || *r != (Result{Outcome: Failed, Code: "format_unsupported"}) {
			t.Errorf("%q: %+v", format, r)
		}
	}
}
