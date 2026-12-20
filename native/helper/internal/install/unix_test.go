//go:build !windows

package install

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/humoyun-dev/net-school/native/helper/internal/browser"
	"github.com/humoyun-dev/net-school/native/helper/internal/hubstatus"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
)

// fakeCmd system buyruqlarini (systemctl, launchctl) yozib oladi; failOn bo'sh bo'lmasa shu buyruq yiqiladi.
type fakeCmd struct {
	calls  []string
	failOn string
}

func (f *fakeCmd) Run(name string, args ...string) error {
	line := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, line)
	for _, prefix := range strings.Split(f.failOn, "|") { // failOn: "|" bilan ajratilgan prefikslar
		if prefix != "" && strings.HasPrefix(line, prefix) {
			return errors.New("fake: " + line)
		}
	}
	return nil
}

// newUnix test ildizi (t.TempDir) ostida, soxta root va soxta buyruqlar bilan Unix o'rnatuvchisi.
func newUnix(t *testing.T, goos string) (*Unix, *fakeCmd, string) {
	t.Helper()
	p, err := layout.ForOS(goos)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	self := filepath.Join(t.TempDir(), "netschool-helper")
	if err := os.WriteFile(self, []byte("#!helper-binary"), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := &fakeCmd{}
	return &Unix{OS: goos, Root: root, Paths: p, Euid: func() int { return 0 }, Cmd: cmd, Self: self}, cmd, root
}

// pkg Companion paketi: layout.CompanionExe'ga nisbatan yo'li bor katalog.
func pkg(t *testing.T, goos string) string {
	t.Helper()
	p, _ := layout.ForOS(goos)
	dir := t.TempDir()
	exe := filepath.Join(dir, strings.TrimPrefix(p.CompanionExe, p.CompanionDir+"/"))
	if err := os.MkdirAll(filepath.Dir(exe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, []byte("companion"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("NetSchool Companion", filepath.Join(filepath.Dir(exe), "link")); err != nil {
		t.Fatal(err)
	}
	return dir
}

func mode(t *testing.T, path string) os.FileMode {
	t.Helper()
	fi, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Mode().Perm()
}

func TestSystemdUnitHasTheSpecValues(t *testing.T) {
	unit := SystemdUnit("/opt/netschool/helper/netschool-helper")
	for _, want := range []string{
		"User=root\n", "Restart=always\n", "RestartSec=1\n", "WantedBy=multi-user.target\n",
		"ExecStart=/opt/netschool/helper/netschool-helper run\n", "StartLimitIntervalSec=0\n", "KillMode=mixed\n",
	} {
		if !strings.Contains(unit, want) {
			t.Errorf("unit'da %q yo'q:\n%s", want, unit)
		}
	}
}

func TestLaunchdPlistsHaveTheSpecValues(t *testing.T) {
	daemon := LaunchdDaemonPlist("/Library/NetSchool/helper/netschool-helper")
	for _, want := range []string{
		"<key>Label</key>\n\t<string>uz.netschool.helper</string>", "<key>RunAtLoad</key>\n\t<true/>", "<key>KeepAlive</key>\n\t<true/>",
		"<string>/Library/NetSchool/helper/netschool-helper</string>\n\t\t<string>run</string>",
	} {
		if !strings.Contains(daemon, want) {
			t.Errorf("daemon plist'da %q yo'q:\n%s", want, daemon)
		}
	}
	// Bo'sh joyli va XML maxsus belgili yo'l buzilmasligi kerak.
	agent := LaunchAgentPlist("/Library/NetSchool/companion/NetSchool Companion.app/Contents/MacOS/NetSchool Companion")
	for _, want := range []string{
		"<key>Label</key>\n\t<string>uz.netschool.companion</string>", "<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>",
		"<key>KeepAlive</key>\n\t<true/>", "<key>RunAtLoad</key>\n\t<true/>", "<string>/Library/NetSchool/companion/NetSchool Companion.app/Contents/MacOS/NetSchool Companion</string>",
	} {
		if !strings.Contains(agent, want) {
			t.Errorf("agent plist'da %q yo'q:\n%s", want, agent)
		}
	}
	if !strings.Contains(LaunchdDaemonPlist("/a&b/<x>"), "/a&amp;b/&lt;x&gt;") {
		t.Error("plist XML belgilarni escape qilmadi")
	}
}

func TestDesktopEntryRunsTheCompanion(t *testing.T) {
	d := DesktopEntry("/opt/netschool/companion/netschool-companion")
	for _, want := range []string{"[Desktop Entry]\n", "Type=Application\n", "Exec=/opt/netschool/companion/netschool-companion\n", "X-GNOME-Autostart-enabled=true\n"} {
		if !strings.Contains(d, want) {
			t.Errorf("desktop'da %q yo'q:\n%s", want, d)
		}
	}
}

func TestInstallRefusesWithoutRoot(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		u, cmd, root := newUnix(t, goos)
		u.Euid = func() int { return 1000 }
		var out bytes.Buffer
		if err := u.Install(pkg(t, goos), false, &out); !errors.Is(err, ErrNotRoot) {
			t.Fatalf("%s: err = %v, want ErrNotRoot", goos, err)
		}
		if _, err := u.HelperKey("tok", false); !errors.Is(err, ErrNotRoot) {
			t.Fatalf("%s helper-key: %v", goos, err)
		}
		if err := u.SetHub("https://hub.school.uz", "dev-1", nil); !errors.Is(err, ErrNotRoot) {
			t.Fatalf("%s set-hub: %v", goos, err)
		}
		if err := u.Uninstall(&out); !errors.Is(err, ErrNotRoot) {
			t.Fatalf("%s uninstall: %v", goos, err)
		}
		if entries, _ := os.ReadDir(root); len(entries) != 0 || len(cmd.calls) != 0 {
			t.Fatalf("%s: root'siz hech narsa yozilmasligi kerak: %v %v", goos, entries, cmd.calls)
		}
	}
	if !strings.Contains(ErrNotRoot.Error(), "root") {
		t.Fatalf("xato matni root'ni aytmaydi: %v", ErrNotRoot)
	}
}

func TestInstallLinuxWritesFilesWithSpecModes(t *testing.T) {
	u, cmd, root := newUnix(t, "linux")
	var out bytes.Buffer
	if err := u.Install(pkg(t, "linux"), false, &out); err != nil {
		t.Fatal(err)
	}
	p := u.Paths
	at := func(path string) string { return filepath.Join(root, path) }

	if got := mode(t, at(p.HelperData)); got != 0o700 {
		t.Errorf("holat papkasi %o, want 700", got)
	}
	for path, want := range map[string]os.FileMode{
		p.HelperExe: 0o755, p.CompanionExe: 0o755,
		"/etc/systemd/system/netschool-helper.service":   0o644,
		"/etc/xdg/autostart/netschool-companion.desktop": 0o644,
	} {
		if got := mode(t, at(path)); got != want {
			t.Errorf("%s: %o, want %o", path, got, want)
		}
	}
	for _, dir := range []string{p.InstallRoot, p.HelperDir, p.DataRoot} {
		if got := mode(t, at(dir)); got&0o022 != 0 {
			t.Errorf("%s boshqalar uchun yoziladigan: %o", dir, got)
		}
	}
	unit, _ := os.ReadFile(at("/etc/systemd/system/netschool-helper.service"))
	if string(unit) != SystemdUnit(p.HelperExe) {
		t.Errorf("unit mazmuni: %s", unit)
	}
	if b, _ := os.ReadFile(at(p.HelperExe)); string(b) != "#!helper-binary" {
		t.Errorf("helper nusxalanmadi: %q", b)
	}
	if target, err := os.Readlink(at(p.CompanionDir + "/link")); err != nil || target != "NetSchool Companion" {
		t.Errorf("symlink saqlanmadi: %q %v", target, err)
	}
	want := []string{"systemctl daemon-reload", "systemctl enable --now netschool-helper.service"}
	if strings.Join(cmd.calls, "|") != strings.Join(want, "|") {
		t.Errorf("buyruqlar %v, want %v", cmd.calls, want)
	}
	if !strings.Contains(out.String(), "enroll") {
		t.Errorf("enroll qilinmagan ogohlantirishi yo'q: %q", out.String())
	}
}

func TestInstallDarwinWritesPlistsAndBootstraps(t *testing.T) {
	u, cmd, root := newUnix(t, "darwin")
	if err := u.Install(pkg(t, "darwin"), false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	p := u.Paths
	daemon := filepath.Join(root, "/Library/LaunchDaemons/uz.netschool.helper.plist")
	agent := filepath.Join(root, "/Library/LaunchAgents/uz.netschool.companion.plist")
	for path, want := range map[string]os.FileMode{daemon: 0o644, agent: 0o644, filepath.Join(root, p.HelperExe): 0o755, filepath.Join(root, p.HelperData): 0o700} {
		if got := mode(t, path); got != want {
			t.Errorf("%s: %o, want %o", path, got, want)
		}
	}
	if b, _ := os.ReadFile(daemon); string(b) != LaunchdDaemonPlist(p.HelperExe) {
		t.Errorf("daemon plist: %s", b)
	}
	if b, _ := os.ReadFile(agent); string(b) != LaunchAgentPlist(p.CompanionExe) {
		t.Errorf("agent plist: %s", b)
	}
	// plist'dagi yo'l prefikssiz (haqiqiy tizim yo'li), bootstrap esa fayl joylashgan yo'lga.
	want := []string{"launchctl bootout system/uz.netschool.helper", "launchctl bootstrap system " + daemon}
	if strings.Join(cmd.calls, "|") != strings.Join(want, "|") {
		t.Errorf("buyruqlar %v, want %v", cmd.calls, want)
	}
}

func TestInstallRefusesAPackageWithoutTheCompanionExe(t *testing.T) {
	u, cmd, root := newUnix(t, "linux")
	if err := u.Install(t.TempDir(), false, &bytes.Buffer{}); err == nil {
		t.Fatal("Companion exe'siz paket qabul qilindi")
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 || len(cmd.calls) != 0 {
		t.Fatalf("yarim o'rnatish: %v %v", entries, cmd.calls)
	}
}

func TestInstallRefusesAStateDirOwnedByASymlink(t *testing.T) {
	u, _, root := newUnix(t, "linux")
	elsewhere := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, u.Paths.DataRoot), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, filepath.Join(root, u.Paths.HelperData)); err != nil {
		t.Fatal(err)
	}
	if err := u.Install(pkg(t, "linux"), false, &bytes.Buffer{}); err == nil {
		t.Fatal("simvolik havolali holat papkasi qabul qilindi")
	}
	if entries, _ := os.ReadDir(elsewhere); len(entries) != 0 {
		t.Fatalf("havola ortiga yozildi: %v", entries)
	}
}

func TestReinstallRestartsAnExistingLinuxService(t *testing.T) {
	u, cmd, _ := newUnix(t, "linux")
	src := pkg(t, "linux")
	if err := u.Install(src, false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	cmd.calls = nil
	if err := u.Install(src, false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	last := cmd.calls[len(cmd.calls)-1]
	if last != "systemctl restart netschool-helper.service" {
		t.Errorf("qayta o'rnatishda restart yo'q: %v", cmd.calls)
	}
}

// Paket menejeri Companion'ni joylagan bo'lsa, qo'lda `install --companion-dir <o'sha papka>` uni qayta nusxalamaydi:
// setuid chrome-sandbox va fayllar o'zgarmaydi. Boshqa manbadan o'rnatish esa nusxalaydi (yuqoridagi testlar).
func TestInstallFromTheInstalledCompanionDirKeepsItInPlace(t *testing.T) {
	u, _, root := newUnix(t, "linux")
	dst := filepath.Join(root, u.Paths.CompanionDir)
	exe := filepath.Join(root, u.Paths.CompanionExe)
	sandbox := filepath.Join(dst, "chrome-sandbox")
	if err := os.MkdirAll(filepath.Dir(exe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, []byte("companion"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sandbox, []byte("sandbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sandbox, 0o755|os.ModeSetuid); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(exe)
	// Symlink orqali ham o'sha papka deb tanilishi kerak.
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(dst, link); err != nil {
		t.Fatal(err)
	}
	for _, src := range []string{dst, link} {
		if err := u.Install(src, false, &bytes.Buffer{}); err != nil {
			t.Fatal(err)
		}
		fi, err := os.Stat(sandbox)
		if err != nil || fi.Mode()&os.ModeSetuid == 0 {
			t.Fatalf("%s: chrome-sandbox setuid yo'qoldi: %v %v", src, fi, err)
		}
		after, _ := os.Stat(exe)
		if !os.SameFile(before, after) {
			t.Fatalf("%s: Companion fayllari qayta yozildi", src)
		}
		if _, err := os.Stat(dst + ".new"); err == nil {
			t.Fatalf("%s: .new qoldi", src)
		}
	}
	// Companion exe'si yo'q papkadan o'rnatish baribir rad etiladi.
	if err := os.Remove(exe); err != nil {
		t.Fatal(err)
	}
	if err := u.Install(dst, false, &bytes.Buffer{}); err == nil {
		t.Fatal("exe yo'q papkadan o'rnatish rad etilishi kerak")
	}
}

func TestStateFilesAre0600AndTheEnrollContractHolds(t *testing.T) {
	u, _, root := newUnix(t, "linux")
	p := u.Paths
	res, err := u.HelperKey("nse_token", false)
	if err != nil {
		t.Fatal(err)
	}
	if res.HelperPublicKey == "" || res.HelperProof == "" || res.DataRootReplaced {
		t.Fatalf("helper-key natijasi: %+v", res)
	}
	raw, _ := json.Marshal(res)
	if !strings.Contains(string(raw), `"helperPublicKey"`) || !strings.Contains(string(raw), `"dataRootReplaced":false`) {
		t.Fatalf("JSON shakli: %s", raw)
	}
	if got := mode(t, filepath.Join(root, p.HelperKeyPending)); got != 0o600 {
		t.Errorf("helper.key.pending %o", got)
	}
	// Kalit hali faollashmagan: set-hub'gacha helper.key yo'q.
	if _, err := os.Stat(filepath.Join(root, p.HelperKey)); err == nil {
		t.Fatal("helper.key set-hub'dan oldin paydo bo'ldi")
	}
	ca := selfSignedPEM(t)
	if err := u.SetHub("https://hub.school.uz:8443", "11111111-1111-4111-8111-111111111111", ca); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{p.HelperKey, p.DeviceJSON, p.HubCA} {
		if got := mode(t, filepath.Join(root, path)); got != 0o600 {
			t.Errorf("%s: %o, want 600", path, got)
		}
	}
	if got := mode(t, filepath.Join(root, p.HelperData)); got != 0o700 {
		t.Errorf("holat papkasi %o", got)
	}
	if _, err := os.Stat(filepath.Join(root, p.HelperKeyPending)); err == nil {
		t.Error("pending kalit helper.key'ga aylanmadi")
	}
	dev, _ := os.ReadFile(filepath.Join(root, p.DeviceJSON))
	if !strings.Contains(string(dev), `"hubOrigin": "https://hub.school.uz:8443"`) {
		t.Errorf("device.json: %s", dev)
	}
	// Qayta chaqiruv (rotate'siz) o'sha kalitni qaytaradi.
	again, err := u.HelperKey("nse_other", false)
	if err != nil || again.HelperPublicKey != res.HelperPublicKey {
		t.Fatalf("kalit o'zgardi: %v %+v", err, again)
	}
	rotated, err := u.HelperKey("nse_other", true)
	if err != nil || rotated.HelperPublicKey == res.HelperPublicKey {
		t.Fatalf("rotate yangi kalit bermadi: %v", err)
	}
	// Yaroqsiz kirishlar hech narsa yozmaydi.
	if _, err := u.HelperKey("bad token", false); err == nil {
		t.Error("yaroqsiz token qabul qilindi")
	}
	if err := u.SetHub("http://hub.school.uz", "d", nil); err == nil {
		t.Error("http origin qabul qilindi")
	}
}

func TestSetHubWithoutAKeyFails(t *testing.T) {
	u, _, _ := newUnix(t, "linux")
	if err := u.SetHub("https://hub.school.uz", "11111111-1111-4111-8111-111111111111", nil); err == nil {
		t.Fatal("kalitsiz set-hub o'tdi")
	}
}

func TestUninstallRemovesOnlyItsOwnFiles(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		u, cmd, root := newUnix(t, goos)
		p := u.Paths
		if err := u.Install(pkg(t, goos), false, &bytes.Buffer{}); err != nil {
			t.Fatal(err)
		}
		if _, err := u.HelperKey("nse_token", false); err != nil {
			t.Fatal(err)
		}
		// Bizniki bo'lmagan fayllar: yonma-yon va ota papkalarda.
		strangers := []string{
			filepath.Join(root, "/etc/systemd/system/other.service"), filepath.Join(root, "/etc/xdg/autostart/other.desktop"),
			filepath.Join(root, "/Library/LaunchDaemons/other.plist"), filepath.Join(root, p.InstallRoot, "keep.txt"),
			filepath.Join(root, p.HelperData, "stranger.json"), filepath.Join(root, p.EnrollDir, "enrollment.json"),
		}
		for _, s := range strangers {
			if err := os.MkdirAll(filepath.Dir(s), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(s, []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		// Yangilash qoldiqlari (`.new`/`.old`) ham olib tashlanadi.
		var leftovers []string
		for _, d := range []string{p.HelperDir, p.CompanionDir} {
			for _, suffix := range []string{".new", ".old"} {
				leftovers = append(leftovers, d+suffix)
				if err := os.MkdirAll(filepath.Join(root, d+suffix), 0o755); err != nil {
					t.Fatal(err)
				}
			}
		}
		cmd.calls = nil
		var out bytes.Buffer
		if err := u.Uninstall(&out); err != nil {
			t.Fatal(err)
		}
		for _, l := range leftovers {
			if _, err := os.Lstat(filepath.Join(root, l)); err == nil {
				t.Errorf("%s: %s qoldi", goos, l)
			}
		}
		for _, s := range strangers {
			if _, err := os.Stat(s); err != nil {
				t.Errorf("%s: begona fayl o'chirildi: %v", goos, err)
			}
		}
		gone := []string{p.HelperExe, p.HelperKey, p.HelperKeyPending, p.DeviceJSON, p.CompanionDir,
			"/etc/systemd/system/netschool-helper.service", "/etc/xdg/autostart/netschool-companion.desktop",
			"/Library/LaunchDaemons/uz.netschool.helper.plist", "/Library/LaunchAgents/uz.netschool.companion.plist"}
		for _, g := range gone {
			if _, err := os.Lstat(filepath.Join(root, g)); err == nil {
				t.Errorf("%s: %s qoldi", goos, g)
			}
		}
		if len(cmd.calls) == 0 {
			t.Errorf("%s: xizmat to'xtatilmadi", goos)
		}
		if !strings.Contains(out.String(), p.HelperData) {
			t.Errorf("%s: begona fayl haqida xabar yo'q: %q", goos, out.String())
		}
	}
}

func TestUninstallRemovesOwnBrowserPolicyAndHostManifests(t *testing.T) {
	cases := map[string]struct{ ours, ourHost, foreign string }{
		"linux":  {"/etc/opt/chrome/policies/managed/netschool.json", "/etc/opt/edge/native-messaging-hosts/" + browser.HostName + ".json", ""},
		"darwin": {"/Library/Managed Preferences/com.google.Chrome.plist", "/Library/Google/Chrome/NativeMessagingHosts/" + browser.HostName + ".json", "/Library/Managed Preferences/com.microsoft.Edge.plist"},
	}
	for goos, c := range cases {
		u, _, root := newUnix(t, goos)
		if err := u.Install(pkg(t, goos), false, &bytes.Buffer{}); err != nil {
			t.Fatal(err)
		}
		write := func(path, data string) {
			full := filepath.Join(root, path)
			if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(full, []byte(data), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		write(c.ours, "<!-- netschool-managed -->\n{}")
		write(c.ourHost, "{}")
		if c.foreign != "" {
			write(c.foreign, "<plist>mdm</plist>")
		}
		if err := u.Uninstall(&bytes.Buffer{}); err != nil {
			t.Fatalf("%s: %v", goos, err)
		}
		for _, g := range []string{c.ours, c.ourHost} {
			if _, err := os.Stat(filepath.Join(root, g)); err == nil {
				t.Errorf("%s: %s qoldi", goos, g)
			}
		}
		if c.foreign != "" {
			if _, err := os.Stat(filepath.Join(root, c.foreign)); err != nil {
				t.Errorf("%s: begona plist o'chirildi: %v", goos, err)
			}
		}
	}
}

// Linux uninstall NetSchool'ning polkit taqiqi va dconf qulfini olib tashlaydi, dconf'ni qayta kompilyatsiya qiladi.
func TestLinuxUninstallRemovesPolkitRuleAndDconfLock(t *testing.T) {
	u, cmd, root := newUnix(t, "linux")
	if err := u.Install(pkg(t, "linux"), false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	files := []string{"etc/polkit-1/rules.d/49-netschool.rules", "etc/dconf/db/local.d/locks/netschool"}
	for _, f := range files {
		full := filepath.Join(root, f)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	cmd.calls = nil
	u.Have = func(string) bool { return true }
	if err := u.Uninstall(&bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if _, err := os.Stat(filepath.Join(root, f)); err == nil {
			t.Errorf("%s qoldi", f)
		}
	}
	if !slices.Contains(cmd.calls, "dconf update") {
		t.Fatalf("dconf update chaqirilmadi: %v", cmd.calls)
	}
}

// dconf yo'q, lekin qulf fayli bor: fayl olinadi, uninstall xato bermaydi.
func TestLinuxUninstallWithoutDconfStillSucceeds(t *testing.T) {
	u, cmd, root := newUnix(t, "linux")
	lock := filepath.Join(root, "etc/dconf/db/local.d/locks/netschool")
	if err := os.MkdirAll(filepath.Dir(lock), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lock, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	u.Have = func(string) bool { return false }
	cmd.failOn = "dconf"
	if err := u.Uninstall(&bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(lock); err == nil {
		t.Fatal("qulf fayli qoldi")
	}
}

func TestUninstallKeepsStateWhenTheServiceDoesNotStop(t *testing.T) {
	u, cmd, root := newUnix(t, "linux")
	if err := u.Install(pkg(t, "linux"), false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if _, err := u.HelperKey("nse_token", false); err != nil {
		t.Fatal(err)
	}
	status := filepath.Join(root, u.Paths.DataRoot, hubstatus.FileName)
	if err := os.WriteFile(status, []byte("online\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd.failOn = "systemctl disable"
	if err := u.Uninstall(&bytes.Buffer{}); err == nil {
		t.Fatal("to'xtamagan xizmat xato bermadi")
	}
	if _, err := os.Stat(filepath.Join(root, u.Paths.HelperKeyPending)); err != nil {
		t.Errorf("xizmat to'xtamadi, lekin holat o'chirildi: %v", err)
	}
	if got, err := os.ReadFile(status); err != nil || string(got) != "online\n" {
		t.Errorf("ishlayotgan xizmatning hub holati o'zgardi: %q %v", got, err)
	}
}

func TestUninstallWithNothingInstalledIsQuiet(t *testing.T) {
	u, cmd, _ := newUnix(t, "linux")
	if err := u.Uninstall(&bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if len(cmd.calls) != 0 {
		t.Errorf("o'rnatilmagan xizmatga buyruq berildi: %v", cmd.calls)
	}
}

func TestUnixRejectsEmptyLayoutPaths(t *testing.T) {
	u, _, _ := newUnix(t, "linux")
	u.Paths.CompanionExe = ""
	if err := u.Install(pkg(t, "linux"), false, &bytes.Buffer{}); err == nil {
		t.Fatal("bo'sh yo'l qabul qilindi")
	}
}

func TestDarwinUninstallChecksWhetherTheDaemonIsStillLoaded(t *testing.T) {
	// bootout yiqildi va daemon hali yuklangan: fayllar va holat o'chirilmaydi.
	u, cmd, root := newUnix(t, "darwin")
	if err := u.Install(pkg(t, "darwin"), false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if _, err := u.HelperKey("nse_token", false); err != nil {
		t.Fatal(err)
	}
	cmd.failOn = "launchctl bootout"
	if err := u.Uninstall(&bytes.Buffer{}); err == nil {
		t.Fatal("yuklangan daemon to'xtamadi, lekin xato yo'q")
	}
	for _, f := range []string{u.Paths.HelperKeyPending, "/Library/LaunchDaemons/uz.netschool.helper.plist", u.Paths.HelperExe} {
		if _, err := os.Stat(filepath.Join(root, f)); err != nil {
			t.Errorf("%s o'chirildi: %v", f, err)
		}
	}
	// bootout yiqildi, lekin daemon yuklanmagan (print ham yiqiladi): o'chirish davom etadi.
	cmd.failOn = "launchctl bootout|launchctl print"
	var out bytes.Buffer
	if err := u.Uninstall(&out); err != nil {
		t.Fatalf("yuklanmagan daemon uchun xato: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "/Library/LaunchDaemons/uz.netschool.helper.plist")); err == nil {
		t.Error("plist qoldi")
	}
}

func TestInstallMakesNewDirsTraversableUnderUmask077(t *testing.T) {
	old := syscall.Umask(0o077)
	defer syscall.Umask(old)
	u, _, root := newUnix(t, "linux")
	if err := u.Install(pkg(t, "linux"), false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{"/etc/xdg/autostart", "/etc/xdg", "/etc/systemd/system", u.Paths.InstallRoot, u.Paths.CompanionDir} {
		if got := mode(t, filepath.Join(root, d)); got != 0o755 {
			t.Errorf("%s: %o, want 755", d, got)
		}
	}
	if got := mode(t, filepath.Join(root, u.Paths.HelperData)); got != 0o700 {
		t.Errorf("holat papkasi %o", got)
	}
}

func TestInstallLinuxRefusesExecPathsSystemdWouldMisread(t *testing.T) {
	for _, bad := range []string{"/opt/net school/helper", "/opt/100%/helper"} {
		u, _, _ := newUnix(t, "linux")
		u.Paths.HelperExe = bad
		if err := u.Install(pkg(t, "linux"), false, &bytes.Buffer{}); err == nil {
			t.Errorf("%q qabul qilindi", bad)
		}
	}
}

func TestCopyBinaryFixesTheModeOfAnAlreadyInstalledHelper(t *testing.T) {
	f := filepath.Join(t.TempDir(), "h")
	if err := os.WriteFile(f, []byte("x"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := copyBinary(f, f); err != nil {
		t.Fatal(err)
	}
	if got := mode(t, f); got != 0o755 {
		t.Errorf("%o, want 755", got)
	}
}

// probeCmd fakeCmd'ni o'raydi: on har buyruqdan oldin chaqiriladi (fayl holatini yozish yoki chaqiruvni yiqitish uchun).
type probeCmd struct {
	*fakeCmd
	on func(line string) error
}

func (p *probeCmd) Run(name string, args ...string) error {
	line := name + " " + strings.Join(args, " ")
	if err := p.on(line); err != nil {
		p.calls = append(p.calls, line)
		return err
	}
	return p.fakeCmd.Run(name, args...)
}

// snapshot dir daraxtini {yo'l: rejim+mazmun} xaritasiga aylantiradi (baytma-bayt solishtirish uchun).
func snapshot(t *testing.T, dir string) map[string]string {
	t.Helper()
	got := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, path)
		fi, _ := os.Lstat(path)
		switch {
		case d.IsDir():
			got[rel] = "dir"
		case fi.Mode()&os.ModeSymlink != 0:
			target, _ := os.Readlink(path)
			got[rel] = "link:" + target
		default:
			b, _ := os.ReadFile(path)
			got[rel] = fi.Mode().String() + ":" + string(b)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// installedOld eski versiya o'rnatilgan tizim; keyin Self yangi helper'ga o'tadi va tasdiq fayli eskirgan holda qoladi.
func installedOld(t *testing.T, goos string) (*Unix, *fakeCmd, string) {
	t.Helper()
	u, cmd, root := newUnix(t, goos)
	if err := u.Install(pkg(t, goos), false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	newSelf := filepath.Join(t.TempDir(), "netschool-helper")
	if err := os.WriteFile(newSelf, []byte("#!new-helper"), 0o700); err != nil {
		t.Fatal(err)
	}
	u.Self = newSelf
	if err := os.WriteFile(filepath.Join(root, u.Paths.UpdateAlive), []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd.calls = nil
	return u, cmd, root
}

// confirmSrc ochilgan yangilanish: ildizida Companion daraxti bilan birga helper va enroll bor (ular Companion'ga tushmaydi).
func confirmSrc(t *testing.T, goos string) string {
	t.Helper()
	dir := pkg(t, goos)
	p, _ := layout.ForOS(goos)
	files := map[string]string{
		strings.TrimPrefix(p.CompanionExe, p.CompanionDir+"/"): "companion-new",
		layout.HelperExeName(goos):                             "#!root-helper",
		"enroll":                                               "#!enroll",
	}
	if goos == "linux" {
		files["chrome-sandbox"] = "sandbox"
	}
	for rel, body := range files {
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// noStale `*.old`/`*.new` qoldiqlari yo'qligini tekshiradi; keep ro'yxatidagi yo'llar (Companion `.old`/`.new`) istisno.
func noStale(t *testing.T, goos, root string, p layout.Paths, keep ...string) {
	t.Helper()
	for _, d := range []string{p.HelperDir, p.CompanionDir} {
		for _, suffix := range []string{".old", ".new"} {
			if slices.Contains(keep, d+suffix) {
				continue
			}
			if _, err := os.Lstat(filepath.Join(root, d+suffix)); err == nil {
				t.Errorf("%s: %s%s qoldi", goos, d, suffix)
			}
		}
	}
}

// noStaleExceptNewCompanion qaytarishdan keyin: yangi Companion daraxti `.new`ga chetga olingan (qaytarilgan relauncher/
// Companion jarayoni undan ishlayotgan bo'lishi mumkin), qolgan hamma qoldiq tozalangan.
func noStaleExceptNewCompanion(t *testing.T, goos, root string, p layout.Paths) {
	t.Helper()
	noStale(t, goos, root, p, p.CompanionDir+".new")
	if b, _ := os.ReadFile(filepath.Join(root, p.CompanionDir+".new", strings.TrimPrefix(p.CompanionExe, p.CompanionDir+"/"))); string(b) != "companion-new" {
		t.Errorf("%s: yangi Companion %s.new'ga chetga olinmadi: %q", goos, p.CompanionDir, b)
	}
}

func TestUnixConfirmInstallSwapsAndKeepsTheOldCompanion(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		u, cmd, root := installedOld(t, goos)
		p := u.Paths
		oldCompanion := snapshot(t, filepath.Join(root, p.CompanionDir))
		var waited string
		u.WaitConfirmed = func(path string, out io.Writer) error {
			waited = path
			if _, err := os.Stat(path); err == nil {
				t.Errorf("%s: update-alive tasdiqdan oldin o'chirilmagan", goos)
			}
			return nil
		}
		if err := u.Install(confirmSrc(t, goos), true, &bytes.Buffer{}); err != nil {
			t.Fatalf("%s: %v", goos, err)
		}
		if waited != filepath.Join(root, p.UpdateAlive) {
			t.Errorf("%s: tasdiq yo'li %q", goos, waited)
		}
		if b, _ := os.ReadFile(filepath.Join(root, p.HelperExe)); string(b) != "#!new-helper" {
			t.Errorf("%s: helper %q", goos, b)
		}
		if b, _ := os.ReadFile(filepath.Join(root, p.CompanionExe)); string(b) != "companion-new" {
			t.Errorf("%s: Companion %q", goos, b)
		}
		// Eski Companion jarayoni (Linux'da Electron relauncher) shu papkadan ishlayotgan bo'lishi mumkin: `.old` qoladi.
		noStale(t, goos, root, p, p.CompanionDir+".old")
		if !reflect.DeepEqual(oldCompanion, snapshot(t, filepath.Join(root, p.CompanionDir+".old"))) {
			t.Errorf("%s: Companion.old eski daraxt emas", goos)
		}
		want := []string{"systemctl daemon-reload", "systemctl restart netschool-helper.service"}
		if goos == "darwin" {
			want = []string{"launchctl bootout system/uz.netschool.helper", "launchctl bootstrap system " + filepath.Join(root, "/Library/LaunchDaemons/uz.netschool.helper.plist")}
		}
		if strings.Join(cmd.calls, "|") != strings.Join(want, "|") {
			t.Errorf("%s: buyruqlar %v, want %v", goos, cmd.calls, want)
		}
	}
}

func TestUnixConfirmInstallRollsBackWithoutConfirmation(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		u, cmd, root := installedOld(t, goos)
		p := u.Paths
		before := [2]map[string]string{snapshot(t, filepath.Join(root, p.HelperDir)), snapshot(t, filepath.Join(root, p.CompanionDir))}
		// Har buyruq chaqirilganda helper fayli yangimi eskimi: macOS tartibi (bootout -> *.old qaytadi -> bootstrap) qat'iy.
		var events []string
		u.Cmd = &probeCmd{fakeCmd: cmd, on: func(line string) error {
			state := "old"
			if b, _ := os.ReadFile(filepath.Join(root, p.HelperExe)); string(b) == "#!new-helper" {
				state = "new"
			}
			events = append(events, strings.Fields(line)[1]+":"+state)
			return nil
		}}
		u.WaitConfirmed = func(string, io.Writer) error { return errors.New("hub'ga yetmadi") }
		var out bytes.Buffer
		if err := u.Install(confirmSrc(t, goos), true, &out); err == nil || !strings.Contains(err.Error(), "hub'ga yetmadi") {
			t.Fatalf("%s: err = %v", goos, err)
		}
		after := [2]map[string]string{snapshot(t, filepath.Join(root, p.HelperDir)), snapshot(t, filepath.Join(root, p.CompanionDir))}
		if !reflect.DeepEqual(before, after) {
			t.Errorf("%s: eski fayllar baytma-bayt qaytmadi:\n%v\n%v", goos, before, after)
		}
		noStaleExceptNewCompanion(t, goos, root, p)
		if !strings.Contains(out.String(), "ogohlantirish") {
			t.Errorf("%s: ogohlantirish chiqmadi: %q", goos, out.String())
		}
		want := []string{"daemon-reload:new", "restart:new", "restart:old"}
		if goos == "darwin" {
			want = []string{"bootout:new", "bootstrap:new", "bootout:new", "bootstrap:old"}
		}
		if strings.Join(events, "|") != strings.Join(want, "|") {
			t.Errorf("%s: tartib %v, want %v", goos, events, want)
		}
	}
}

func TestUnixConfirmInstallRollsBackWhenTheServiceFails(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		u, cmd, root := installedOld(t, goos)
		p := u.Paths
		before := snapshot(t, filepath.Join(root, p.CompanionDir))
		failed := false
		u.Cmd = &probeCmd{fakeCmd: cmd, on: func(line string) error { // xizmatni birinchi ishga tushirish yiqiladi
			if !failed && (strings.HasPrefix(line, "systemctl restart") || strings.HasPrefix(line, "launchctl bootstrap")) {
				failed = true
				return errors.New("fake: " + line)
			}
			return nil
		}}
		u.WaitConfirmed = func(string, io.Writer) error { t.Error("xizmat yiqilgan, tasdiq kutilmasligi kerak"); return nil }
		if err := u.Install(confirmSrc(t, goos), true, &bytes.Buffer{}); err == nil {
			t.Fatalf("%s: xato qaytmadi", goos)
		}
		if !reflect.DeepEqual(before, snapshot(t, filepath.Join(root, p.CompanionDir))) {
			t.Errorf("%s: Companion qaytmadi", goos)
		}
		if b, _ := os.ReadFile(filepath.Join(root, p.HelperExe)); string(b) != "#!helper-binary" {
			t.Errorf("%s: helper qaytmadi: %q", goos, b)
		}
		noStaleExceptNewCompanion(t, goos, root, p)
		// Yiqilgan chaqiruv ham yoziladi: qaytarishda kamida yana bittasi (eski xizmatni ishga tushirish) bo'lishi kerak.
		starts := 0
		for _, c := range cmd.calls {
			if strings.HasPrefix(c, "systemctl restart") || strings.HasPrefix(c, "launchctl bootstrap") {
				starts++
			}
		}
		if starts != 2 {
			t.Errorf("%s: xizmat %d marta ishga tushirildi, want 2 (yiqilgan + qaytarish): %v", goos, starts, cmd.calls)
		}
	}
}

func TestUnixConfirmInstallRollsBackAMidSwapFailureWithoutTouchingTheService(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		u, cmd, root := installedOld(t, goos)
		p := u.Paths
		before := [2]map[string]string{snapshot(t, filepath.Join(root, p.HelperDir)), snapshot(t, filepath.Join(root, p.CompanionDir))}
		// Helper papkasi almashadi, Companion'niki yiqiladi.
		orig := renameDir
		defer func() { renameDir = orig }()
		renameDir = func(from, to string) error {
			if to == filepath.Join(root, p.CompanionDir) {
				return errors.New("fake: rename")
			}
			return orig(from, to)
		}
		u.WaitConfirmed = func(string, io.Writer) error { t.Error("almashtirish yiqilgan, tasdiq kutilmasligi kerak"); return nil }
		if err := u.Install(confirmSrc(t, goos), true, &bytes.Buffer{}); err == nil {
			t.Fatalf("%s: xato qaytmadi", goos)
		}
		renameDir = orig
		after := [2]map[string]string{snapshot(t, filepath.Join(root, p.HelperDir)), snapshot(t, filepath.Join(root, p.CompanionDir))}
		if !reflect.DeepEqual(before, after) {
			t.Errorf("%s: papkalar baytma-bayt qaytmadi:\n%v\n%v", goos, before, after)
		}
		noStale(t, goos, root, p)
		if len(cmd.calls) != 0 {
			t.Errorf("%s: xizmatga tegilmasligi kerak: %v", goos, cmd.calls)
		}
	}
}

func TestUnixConfirmInstallClearsStaleAsideDirsOfAPreviousUpdate(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		u, _, root := installedOld(t, goos)
		p := u.Paths
		u.WaitConfirmed = func(string, io.Writer) error { return errors.New("hub'ga yetmadi") }
		if err := u.Install(confirmSrc(t, goos), true, &bytes.Buffer{}); err == nil { // 1: qaytarildi, companion.new qoldi
			t.Fatalf("%s: xato qaytmadi", goos)
		}
		u.WaitConfirmed = func(string, io.Writer) error { return nil }
		if err := os.WriteFile(filepath.Join(root, p.CompanionDir+".new", "stale"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(root, p.CompanionDir+".old"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, p.CompanionDir+".old", "stale"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := u.Install(confirmSrc(t, goos), true, &bytes.Buffer{}); err != nil { // 2: tasdiqlandi
			t.Fatalf("%s: %v", goos, err)
		}
		noStale(t, goos, root, p, p.CompanionDir+".old")
		for _, d := range []string{p.CompanionDir, p.CompanionDir + ".old"} {
			if _, err := os.Lstat(filepath.Join(root, d, "stale")); err == nil {
				t.Errorf("%s: %s ichida eski qoldiq qoldi", goos, d)
			}
		}
	}
}

func TestUnixConfirmInstallMakesNewDirsTraversableUnderUmask077(t *testing.T) {
	old := syscall.Umask(0o077)
	defer syscall.Umask(old)
	u, _, root := installedOld(t, "linux")
	u.WaitConfirmed = func(string, io.Writer) error { return nil }
	if err := u.Install(confirmSrc(t, "linux"), true, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{u.Paths.HelperDir, u.Paths.CompanionDir} {
		if got := mode(t, filepath.Join(root, d)); got != 0o755 {
			t.Errorf("%s: %o, want 755", d, got)
		}
	}
	if got := mode(t, filepath.Join(root, u.Paths.HelperExe)); got != 0o755 {
		t.Errorf("helper %o, want 755", got)
	}
}

func TestUnixConfirmInstallSkipsTheHelperInCompanionAndKeepsSandboxSetuid(t *testing.T) {
	u, _, root := installedOld(t, "linux")
	u.WaitConfirmed = func(string, io.Writer) error { return nil }
	if err := u.Install(confirmSrc(t, "linux"), true, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	comp := filepath.Join(root, u.Paths.CompanionDir)
	for _, rel := range []string{"netschool-helper", "enroll"} {
		if _, err := os.Lstat(filepath.Join(comp, rel)); err == nil {
			t.Errorf("%s Companion katalogiga tushdi", rel)
		}
	}
	fi, err := os.Stat(filepath.Join(comp, "chrome-sandbox"))
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode()&os.ModeSetuid == 0 || fi.Mode().Perm() != 0o755 {
		t.Errorf("chrome-sandbox rejimi %v, want setuid 0755", fi.Mode())
	}
}

func TestUnixInstallWithoutConfirmUnchanged(t *testing.T) {
	u, cmd, root := installedOld(t, "linux")
	u.WaitConfirmed = func(string, io.Writer) error { t.Error("--confirmsiz tasdiq kutilmaydi"); return nil }
	if err := u.Install(pkg(t, "linux"), false, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, u.Paths.UpdateAlive)); err != nil {
		t.Errorf("update-alive tegilmasligi kerak: %v", err)
	}
	if last := cmd.calls[len(cmd.calls)-1]; last != "systemctl restart netschool-helper.service" {
		t.Errorf("buyruqlar %v", cmd.calls)
	}
}
