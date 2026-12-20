//go:build linux || darwin

package service

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
	"github.com/humoyun-dev/net-school/native/helper/internal/software"
	"github.com/humoyun-dev/net-school/native/helper/internal/update"
)

func TestUnixInstallerCommandUsesATransientUnit(t *testing.T) {
	exe := filepath.Join("/d", layout.HelperExeName(runtime.GOOS))
	name, args, setsid := unixInstallerCommand("/d", "/log/u.log", true)
	want := []string{
		"--unit", "netschool-update", "--collect", "--wait", "--quiet",
		"-p", "StandardOutput=append:/log/u.log", "-p", "StandardError=append:/log/u.log", "--",
		exe, "install", "--companion-dir", "/d", "--confirm",
	}
	if name != "systemd-run" || !slices.Equal(args, want) || setsid {
		t.Fatalf("%q %q setsid=%v", name, args, setsid)
	}
	name, args, setsid = unixInstallerCommand("/d", "/log/u.log", false)
	if name != exe || !slices.Equal(args, []string{"install", "--companion-dir", "/d", "--confirm"}) || !setsid {
		t.Fatalf("%q %q setsid=%v", name, args, setsid)
	}
}

func TestUnixInstallerModeNeverFallsBackToTheServiceCgroupUnderSystemd(t *testing.T) {
	for _, c := range []struct {
		running, haveRun, systemd, fails bool
	}{
		{running: true, haveRun: true, systemd: true},
		{running: true, haveRun: false, fails: true}, // systemd bor, systemd-run yo'q: Setsid ham xizmat cgroup'ida qolardi
		{running: false, haveRun: false},             // macOS va systemd'siz Linux: Setsid
		{running: false, haveRun: true},
	} {
		systemd, err := unixInstallerMode(c.running, c.haveRun)
		if systemd != c.systemd || (err != nil) != c.fails {
			t.Errorf("%+v: systemd=%v err=%v", c, systemd, err)
		}
	}
}

// releaseKey sinov uchun reliz kalitini vaqtincha o'rnatadi (dev build'da u bo'sh).
func releaseKey(t *testing.T, own string) ed25519.PrivateKey {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	oldKey, oldSeq := update.PublicKey, update.Sequence
	update.PublicKey, update.Sequence = base64.StdEncoding.EncodeToString(pub), own
	t.Cleanup(func() { update.PublicKey, update.Sequence = oldKey, oldSeq })
	return priv
}

// signedPackage `NSUPDATE1\n<manifest>\n<imzo>\n<zip>` paketi; zip'da helper binary'si bor (withExe) yoki yo'q.
func signedPackage(t *testing.T, key ed25519.PrivateKey, sequence int64, withExe bool) []byte {
	t.Helper()
	var z bytes.Buffer
	w := zip.NewWriter(&z)
	name := "data.txt"
	if withExe {
		name = layout.HelperExeName(runtime.GOOS)
	}
	f, _ := w.Create(name)
	f.Write([]byte("x"))
	w.Close()
	sum := sha256.Sum256(z.Bytes())
	raw, _ := json.Marshal(update.Manifest{
		Purpose: update.Purpose, Version: "v2", Sequence: sequence, Arch: runtime.GOARCH, OS: runtime.GOOS,
		Size: int64(z.Len()), SHA256: hex.EncodeToString(sum[:]),
	})
	out := []byte("NSUPDATE1\n")
	out = append(out, raw...)
	out = append(out, "\n"+base64.StdEncoding.EncodeToString(ed25519.Sign(key, raw))+"\n"...)
	return append(out, z.Bytes()...)
}

func updatePaths(t *testing.T) layout.Paths {
	d := t.TempDir()
	return layout.Paths{
		Packages: filepath.Join(d, "packages"), UpdateDir: filepath.Join(d, "update"),
		UpdatePending: filepath.Join(d, "update-pending.json"), UpdateAlive: filepath.Join(d, "update-alive"),
		UpdateLog: filepath.Join(d, "update.log"),
	}
}

func runUpdateOf(t *testing.T, p layout.Paths, body []byte, start func(dir string) error) (software.Result, error) {
	t.Helper()
	sum := sha256.Sum256(body)
	a := hub.SoftwareAction{ID: "u1", Type: "update", Format: "nsu", SHA256: hex.EncodeToString(sum[:]), Size: int64(len(body))}
	h := &unixHub{action: &a}
	fetch := func(_ context.Context, w io.Writer) error { _, err := w.Write(body); return err }
	return runUnixUpdate(context.Background(), p, h, a, fetch, start)
}

func TestRunUnixUpdateWithoutKeyIsNotSupported(t *testing.T) {
	releaseKey(t, "1000")
	update.PublicKey = "" // dev build
	called := false
	r, err := runUpdateOf(t, updatePaths(t), []byte("x"), func(string) error { called = true; return nil })
	if err != nil || r != (software.Result{Outcome: software.Failed, Code: "not_supported"}) || called {
		t.Fatalf("%+v %v called=%v", r, err, called)
	}
}

func TestRunUnixUpdateStartsTheInstallerOnlyForAVerifiedPackage(t *testing.T) {
	key := releaseKey(t, "1000")
	p := updatePaths(t)
	var dirs []string
	var pendingAtStart update.Pending
	start := func(dir string) error {
		dirs = append(dirs, dir)
		pendingAtStart, _ = update.ReadPending(p.UpdatePending)
		return errors.New("o'rnatuvchi qaytdi")
	}
	// Imzolangan va yangiroq paket: o'rnatuvchi ishga tushadi, oldin Pending yoziladi; qaytsa — install_failed.
	r, err := runUpdateOf(t, p, signedPackage(t, key, 2000, true), start)
	if err != nil || r != (software.Result{Outcome: software.Failed, Code: "install_failed"}) {
		t.Fatalf("%+v %v", r, err)
	}
	if !slices.Equal(dirs, []string{p.UpdateDir}) || pendingAtStart != (update.Pending{ID: "u1", Sequence: 2000}) {
		t.Fatalf("dirs=%q pending=%+v", dirs, pendingAtStart)
	}
	if _, err := update.ReadPending(p.UpdatePending); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("kutilayotgan yozuv qoldi")
	}
	// Eskirgan, boshqa kalit bilan imzolangan va binary'siz paket rad etiladi: o'rnatuvchi chaqirilmaydi.
	_, otherKey, _ := ed25519.GenerateKey(rand.Reader)
	for code, body := range map[string][]byte{
		"not_newer":     signedPackage(t, key, 1000, true),
		"bad_signature": signedPackage(t, otherKey, 2000, true),
		"bad_package":   signedPackage(t, key, 2000, false),
	} {
		dirs = nil
		r, err := runUpdateOf(t, p, body, start)
		if err != nil || r != (software.Result{Outcome: software.Failed, Code: code}) || len(dirs) != 0 {
			t.Fatalf("%s: %+v %v dirs=%q", code, r, err, dirs)
		}
	}
}

func TestUnixStatusAnnouncesUpdateWhenTheBuildCanSelfUpdate(t *testing.T) {
	for _, tc := range []struct {
		key  bool
		want []string
	}{{false, []string{"software"}}, {true, []string{"software", "update"}}} {
		if tc.key {
			releaseKey(t, "1000")
		}
		w := newUnixWorld(t, func(e *unixEnv) { e.Installer = &fakeUnixInstaller{} })
		w.steps(2)
		if got := w.last().Features; !slices.Equal(got, tc.want) {
			t.Fatalf("key=%v features = %v", tc.key, got)
		}
		w.svc.d.Software.Stop()
	}
}
