//go:build linux || darwin

package install

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/humoyun-dev/net-school/native/helper/internal/hubstatus"
)

func TestUninstallClearsPublishedHubStatus(t *testing.T) {
	// Daemon faqat ishonchli ota katalogga yozadi; Docker sinovida TMPDIR alohida tmpfs.
	info, err := os.Stat(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() != 0 || info.Mode().Perm()&0o022 != 0 {
		t.Skip("root va himoyalangan TMPDIR kerak")
	}
	for _, goos := range []string{"linux", "darwin"} {
		t.Run(goos, func(t *testing.T) {
			u, _, _ := newUnix(t, goos)
			dir := u.abs(u.Paths.DataRoot)
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := hubstatus.Publish(dir, hubstatus.Online); err != nil {
				t.Fatal(err)
			}
			keep := filepath.Join(dir, "hub-status.saved")
			if err := os.WriteFile(keep, []byte("saqlansin"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := u.Uninstall(io.Discard); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(filepath.Join(dir, hubstatus.FileName)); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("holat qoldi: %v", err)
			}
			if got, err := os.ReadFile(keep); err != nil || string(got) != "saqlansin" {
				t.Fatalf("begona fayl o'zgardi: %q %v", got, err)
			}
		})
	}
}
