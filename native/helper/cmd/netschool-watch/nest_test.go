package main

import (
	"flag"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Nest sinovi uchun maxsus kirish. Faqat aniq tanlangan test va vaqtinchalik sintetik katalog bilan ishlaydi.
// os.Exit stdout'ga Go test natijasini qo'shmasdan, haqiqiy brokerning chiqish kodini saqlaydi.
func TestNestWatchBroker(t *testing.T) {
	dir := os.Getenv("B02_TEST_WATCH_PROFILE")
	if dir == "" || flag.Lookup("test.run").Value.String() != "^TestNestWatchBroker$" {
		t.Skip("ajratilgan Nest sinovi uchun")
	}
	os.Exit(runNestPiped(func() (*os.Root, error) { return openTestProfile(dir) }))
}

func openTestProfile(dir string) (*os.Root, error) {
	if !filepath.IsAbs(dir) {
		return nil, errProfile
	}
	bases := []string{os.TempDir()}
	if runtime.GOOS == "linux" {
		bases = append(bases, "/dev/shm")
	}
	for _, base := range bases {
		rel, err := filepath.Rel(base, dir)
		if err != nil || rel == "." || !filepath.IsLocal(rel) {
			continue
		}
		root, err := os.OpenRoot(base)
		if err != nil {
			return nil, err
		}
		for _, name := range strings.Split(rel, string(filepath.Separator)) {
			child, err := openChildDir(root, name)
			root.Close()
			if err != nil {
				return nil, err
			}
			root = child
		}
		return root, nil
	}
	return nil, errProfile
}

// Linux'da Node child_process stdio uchun socketpair ishlatishi mumkin.
// Bu ko'prik faqat test binarida: broker ikkala uchida ham haqiqiy quvurni tekshiradi.
func runNestPiped(openProfile func() (*os.Root, error)) int {
	in, out := os.Stdin, os.Stdout
	isSocket := func(f *os.File) bool {
		st, err := f.Stat()
		return runtime.GOOS == "linux" && err == nil && st.Mode()&os.ModeSocket != 0
	}
	if isSocket(in) {
		r, w, err := os.Pipe()
		if err != nil {
			return 2
		}
		defer r.Close()
		go func() { _, _ = io.Copy(w, os.Stdin); w.Close() }()
		in = r
	}
	if !isSocket(out) {
		return runPiped(in, out, openProfile)
	}
	r, w, err := os.Pipe()
	if err != nil {
		return 2
	}
	defer r.Close()
	drained := make(chan error, 1)
	go func() { _, err := io.Copy(os.Stdout, r); r.Close(); drained <- err }()
	code := runPiped(in, w, openProfile)
	w.Close()
	select {
	case err := <-drained:
		if err != nil {
			return 1
		}
	case <-time.After(requestLimit):
		return 1
	}
	return code
}
