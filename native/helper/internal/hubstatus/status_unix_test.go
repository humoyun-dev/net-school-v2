//go:build linux || darwin

package hubstatus

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Ijobiy testlar: root va faqat root yoza oladigan TMPDIR (masalan, Docker tmpfs /fixture).
func protectedTemp(t *testing.T) string {
	t.Helper()
	info, err := os.Stat(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() != 0 || info.Mode().Perm()&0o022 != 0 {
		t.Skip("root va himoyalangan TMPDIR kerak")
	}
	return t.TempDir()
}

func TestReportStatesAndFreshness(t *testing.T) {
	dir := protectedTemp(t)
	path := filepath.Join(dir, FileName)
	for _, state := range []State{Online, ReportFailed, ConfigUnavailable} {
		if err := Publish(dir, state); err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(path)
		if err != nil || string(b) != string(state)+"\n" {
			t.Fatal("holat fayli shartnomaga mos emas", err)
		}
		fi, err := os.Lstat(path)
		if err != nil || fi.Mode() != 0o644 {
			t.Fatal("holat faylining rejimi", err)
		}
		for _, age := range []time.Duration{0, MaxAge, MaxAge + time.Nanosecond, -time.Nanosecond} {
			got, err := Read(dir, func() time.Time { return fi.ModTime().Add(age) })
			if age >= 0 && age <= MaxAge {
				if got != state || err != nil {
					t.Fatalf("yosh %v: %q, %v", age, got, err)
				}
			} else if err == nil || got != "" {
				t.Fatalf("yosh %v qabul qilindi", age)
			}
		}
	}
	if Publish(dir, "begona") == nil {
		t.Fatal("noma'lum token yozildi")
	}
	for range 2 {
		if err := Clear(dir); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := Read(dir, time.Now); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("tozalashdan keyin: %v", err)
	}
}

func TestClockSampledAfterFileStat(t *testing.T) {
	dir := protectedTemp(t)
	if err := Publish(dir, Online); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, FileName)
	stamp := time.Unix(1700000000, 0)
	setMtime := func(mtime time.Time) {
		t.Helper()
		if err := os.Chtimes(path, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}
	setMtime(stamp)
	state, err := Read(dir, func() time.Time {
		// fstat yakunlangan: yangi mtime faqat keyingi o'qishga ta'sir qilishi kerak.
		setMtime(stamp.Add(time.Second))
		return stamp
	})
	if err != nil || state != Online {
		t.Fatalf("birinchi o'qish: %q, %v", state, err)
	}
	if _, err := Read(dir, func() time.Time { return stamp }); err == nil {
		t.Fatal("keyingi o'qishda kelajakdagi mtime qabul qilindi")
	}
}

func TestLeafMustBeOneOrdinaryPublicLine(t *testing.T) {
	dir := protectedTemp(t)
	path := filepath.Join(dir, FileName)
	if err := Publish(dir, Online); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{"", "online", "online\r\n", "online\n\n", "ONLINE\n", "unknown\n", "online\x00\n", "report_failed\nextra\n"} {
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Read(dir, time.Now); err == nil {
			t.Fatalf("qabul qilindi: %q", body)
		}
	}
	if err := Publish(dir, Online); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o666); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(dir, time.Now); err == nil {
		t.Fatal("yoziladigan fayl qabul qilindi")
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(path, 65534, 65534); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(dir, time.Now); err == nil {
		t.Fatal("root bo'lmagan fayl qabul qilindi")
	}
	if err := Publish(dir, Online); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(dir, "other")
	if err := os.Link(path, other); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(dir, time.Now); err == nil {
		t.Fatal("qo'shimcha hardlink qabul qilindi")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, path); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(dir, time.Now); err == nil {
		t.Fatal("symlink qabul qilindi")
	}
	if err := Clear(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, path); err != nil {
		t.Fatal(err)
	}
	if err := Publish(dir, ReportFailed); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(other); err != nil || string(b) != "online\n" {
		t.Fatal("havola nishoni o'zgardi", err)
	}
	if err := Clear(dir); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(dir, time.Now); err == nil {
		t.Fatal("FIFO qabul qilindi")
	}
}

func TestUntrustedParentAndMissingDirectory(t *testing.T) {
	base := protectedTemp(t)
	dir := filepath.Join(base, "data")
	if err := Publish(dir, Online); err == nil {
		t.Fatal("yo'q papka yaratildi")
	}
	if err := Clear(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := Publish(dir, Online); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	check := func(root string) {
		t.Helper()
		if _, err := Read(root, time.Now); err == nil {
			t.Fatal("ishonchsiz yo'l o'qildi")
		}
		if Publish(root, ReportFailed) == nil || Clear(root) == nil {
			t.Fatal("ishonchsiz yo'lga yozildi")
		}
	}
	check(link)
	if err := os.Chmod(base, 0o777); err != nil {
		t.Fatal(err)
	}
	check(dir)
	if err := os.Chmod(base, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(dir, 65534, 65534); err != nil {
		t.Fatal(err)
	}
	check(dir)
}

func TestAtomicPublication(t *testing.T) {
	dir := protectedTemp(t)
	if err := Publish(dir, Online); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for _, state := range []State{Online, ReportFailed} {
		wg.Go(func() {
			for range 64 {
				if err := Publish(dir, state); err != nil {
					t.Error(err)
					return
				}
			}
		})
	}
	for range 128 {
		state, err := Read(dir, time.Now)
		if err != nil || (state != Online && state != ReportFailed) {
			t.Errorf("atomar o'qish: %q, %v", state, err)
			break
		}
	}
	wg.Wait()
	items, err := os.ReadDir(dir)
	if err != nil || len(items) != 1 || items[0].Name() != FileName {
		t.Fatal("vaqtinchalik fayl qolgan", err)
	}
}
