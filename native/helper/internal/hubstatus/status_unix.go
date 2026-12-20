//go:build linux || darwin

package hubstatus

import (
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

var errInvalid = errors.New("hub holati ishonchli emas")

// rootDir kataloglarni yaratmaydi. Har bir keyingi nom tekshirilgan ota fd'ga nisbatan ochiladi.
func rootDir(path string) (int, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" {
		return -1, errInvalid
	}
	const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	fd, err := unix.Open("/", flags, 0)
	if err != nil {
		return -1, err
	}
	for _, name := range strings.Split(path[1:], "/") {
		if err := trustedDir(fd); err != nil {
			unix.Close(fd)
			return -1, err
		}
		child, err := unix.Openat(fd, name, flags, 0)
		unix.Close(fd)
		if err != nil {
			return -1, err
		}
		fd = child
	}
	if err := trustedDir(fd); err != nil {
		unix.Close(fd)
		return -1, err
	}
	return fd, nil
}

func trustedDir(fd int) error {
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return err
	}
	if st.Uid != 0 || st.Mode&0o022 != 0 {
		return errInvalid
	}
	return checkACL(fd)
}

// Publish avval yangi inode'ni to'ldiradi. Oldingi fayl ochilmaydi va uning rejimi o'zgarmaydi.
func Publish(dataRoot string, state State) error {
	if !state.valid() || os.Geteuid() != 0 {
		return errInvalid
	}
	dir, err := rootDir(dataRoot)
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	name := ".hub-status-" + rand.Text()
	fd, err := unix.Openat(dir, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(dir, name, 0)
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	if err := checkACL(fd); err != nil {
		return err
	}
	if _, err := io.WriteString(f, string(state)+"\n"); err != nil {
		return err
	}
	// Faqat yangi ochiq holat fayli. Papka va helperning maxfiy fayllariga tegilmaydi.
	if err := f.Chmod(0o644); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return unix.Renameat(dir, name, dir, FileName)
}

func Clear(dataRoot string) error {
	dir, err := rootDir(dataRoot)
	if err == nil {
		defer unix.Close(dir)
		err = unix.Unlinkat(dir, FileName, 0)
	}
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	return err
}

func validFile(st *unix.Stat_t) bool {
	// Read ochgan inode atomar almashtirish bilan yo'ldan uzilgan bo'lishi mumkin (Nlink == 0).
	return st.Mode&unix.S_IFMT == unix.S_IFREG && st.Mode&0o7777 == 0o644 && st.Uid == 0 && st.Nlink <= 1 &&
		st.Size > 0 && st.Size <= int64(len(ConfigUnavailable)+1)
}

// Read oddiy foydalanuvchiga mo'ljallangan. Xato, eskirgan yoki kelajakdagi vaqt — noma'lum holat.
func Read(dataRoot string, now func() time.Time) (State, error) {
	dir, err := rootDir(dataRoot)
	if err != nil {
		return "", err
	}
	defer unix.Close(dir)
	var st unix.Stat_t
	if err := unix.Fstatat(dir, FileName, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return "", err
	}
	if !validFile(&st) {
		return "", errInvalid
	}
	fd, err := unix.Openat(dir, FileName, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return "", err
	}
	f := os.NewFile(uintptr(fd), FileName)
	defer f.Close()
	if err := unix.Fstat(fd, &st); err != nil {
		return "", err
	}
	if !validFile(&st) {
		return "", errInvalid
	}
	if err := checkACL(fd); err != nil {
		return "", err
	}
	// Ochilgan inode mtime'i olingandan keyin soatni o'qiymiz: shu paytgacha yangi hisobot kelishi mumkin.
	age := now().Sub(time.Unix(st.Mtim.Sec, st.Mtim.Nsec))
	if age < 0 || age > MaxAge {
		return "", errInvalid
	}
	b, err := io.ReadAll(io.LimitReader(f, int64(len(ConfigUnavailable)+2)))
	if err != nil {
		return "", err
	}
	token, ok := strings.CutSuffix(string(b), "\n")
	state := State(token)
	if !ok || !state.valid() {
		return "", errInvalid
	}
	return state, nil
}
