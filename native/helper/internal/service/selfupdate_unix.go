//go:build linux || darwin

package service

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
	"github.com/humoyun-dev/net-school/native/helper/internal/software"
	"github.com/humoyun-dev/net-school/native/helper/internal/syscmd"
	"github.com/humoyun-dev/net-school/native/helper/internal/update"
)

// runUnixUpdate o'zini yangilash: paketni yuklab tekshiradi va start bilan undagi o'rnatuvchini ishga tushiradi
// (Windows `runUpdate` bilan bir xil mantiq, Unix yo'llari).
func runUnixUpdate(ctx context.Context, p layout.Paths, h SoftwareHub, a hub.SoftwareAction, fetch software.Fetcher, start func(dir string) error) (software.Result, error) {
	key, own, ok := update.Own()
	if !ok {
		return software.Result{Outcome: software.Failed, Code: "not_supported"}, nil
	}
	file := filepath.Join(p.Packages, a.SHA256+".nsu")
	defer func() { _ = os.Remove(file) }()
	refused, err := software.Download(ctx, software.Package{SHA256: a.SHA256, Size: a.Size}, file, fetch)
	if err != nil {
		return software.Result{}, err
	}
	if refused != nil {
		return *refused, nil
	}
	r, err := update.Apply(ctx, a.ID, file, update.Deps{
		Key: key, Own: own, Arch: runtime.GOARCH, OS: runtime.GOOS, Dir: p.UpdateDir, Pending: p.UpdatePending,
		StillWanted: func(ctx context.Context) (bool, error) {
			now, err := h.SoftwareAction(ctx)
			return err == nil && now != nil && now.ID == a.ID, err
		},
		Install: start,
	})
	return software.Result{Outcome: r.Outcome, Code: r.Code}, err
}

// unixInstallerCommand paketdagi o'rnatuvchi buyrug'i. systemd bor bo'lsa u vaqtinchalik unit'da ishlaydi: helper
// xizmati to'xtatilganda (cgroup bilan) o'rnatuvchi o'lmaydi. Yo'q bo'lsa (macOS) yangi sessiyada (Setsid) ishlaydi:
// launchd xizmatni to'xtatganda signal faqat o'z jarayon guruhiga ketadi.
func unixInstallerCommand(dir, logPath string, systemd bool) (name string, args []string, setsid bool) {
	exe := filepath.Join(dir, layout.HelperExeName(runtime.GOOS))
	install := []string{"install", "--companion-dir", dir, "--confirm"}
	if !systemd {
		return exe, install, true
	}
	args = []string{
		"--unit", "netschool-update", "--collect", "--wait", "--quiet",
		"-p", "StandardOutput=append:" + logPath, "-p", "StandardError=append:" + logPath, "--", exe,
	}
	return "systemd-run", append(args, install...), false
}

// unixInstallerMode systemd'da ishlaymizmi (systemdRunning) va systemd-run bormi (haveSystemdRun) bo'yicha usul tanlaydi.
// systemd ishlayotgan bo'lsa-yu systemd-run topilmasa xato: to'g'ridan-to'g'ri ishga tushirilgan o'rnatuvchi xizmat
// cgroup'ida qolib, o'zining `systemctl restart`i bilan o'zini o'ldirardi (hech narsaga tegilmay `install_failed`).
func unixInstallerMode(systemdRunning, haveSystemdRun bool) (systemd bool, err error) {
	if systemdRunning && !haveSystemdRun {
		return false, errors.New("systemd ishlayapti, lekin systemd-run topilmadi: yangilash boshlanmadi")
	}
	return systemdRunning, nil
}

// startUnixInstaller o'rnatuvchini xizmat ctx'isiz ishga tushiradi va tugashini kutadi (u xizmatni to'xtatadi; qaytsa
// update.Apply `install_failed` deydi).
func startUnixInstaller(dir, logPath string) error {
	systemdRun, runErr := syscmd.Resolve("systemd-run")
	_, statErr := os.Stat("/run/systemd/system")
	systemd, err := unixInstallerMode(statErr == nil, runErr == nil)
	if err != nil {
		return err
	}
	name, args, setsid := unixInstallerCommand(dir, logPath, systemd)
	if systemd {
		name = systemdRun // PATH'ga ishonilmaydi: tizim papkasidagi yo'l
	}
	log, err := os.Create(logPath)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd := exec.Command(name, args...)
	cmd.Stdout, cmd.Stderr = log, log
	if setsid {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	}
	return cmd.Run()
}
