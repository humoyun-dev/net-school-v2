package main

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func socketPair(t *testing.T) (*os.File, *os.File) {
	t.Helper()
	fds := must(unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0))
	parent := os.NewFile(uintptr(fds[0]), "parent")
	child := os.NewFile(uintptr(fds[1]), "child")
	t.Cleanup(func() { parent.Close(); child.Close() })
	return parent, child
}

// Nest ishlatadigan test kirishini haqiqiy socketpair, 5 s interval va 409 bilan uchidan uchigacha tekshiramiz.
func TestNestEntryLifecycle(t *testing.T) {
	var ended atomic.Bool
	f := newFixture(t, func(n int, w http.ResponseWriter, r *http.Request) {
		if ended.Load() {
			w.WriteHeader(http.StatusConflict)
			return
		}
		validReply(n, w, r)
	})
	// REST mijozida mahalliy qo'shimcha CA bo'lsa ham tizim CA'si ishlashi kerak.
	systemCA := filepath.Join(f.dir, "synthetic-system.pem")
	if err := os.Rename(filepath.Join(f.dir, "hub-ca.pem"), systemCA); err != nil {
		t.Fatal(err)
	}
	_, extraCA := certs()
	f.write(t, "hub-ca.pem", extraCA)

	cmd := testChild(t, f)
	cmd.Env = append(cmd.Env, "SSL_CERT_FILE="+systemCA, "SSL_CERT_DIR="+t.TempDir())
	parentIn, childIn := socketPair(t)
	parentOut, childOut := socketPair(t)
	var stderr bytes.Buffer
	cmd.Stdin, cmd.Stdout, cmd.Stderr = childIn, childOut, &stderr
	if isPipe(childIn) || isPipe(childOut) {
		t.Fatal("socketpair oddiy brokerga o'tmasligi kerak")
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	childIn.Close()
	childOut.Close()
	defer parentIn.Close()
	start := time.Now()
	checkHello(t, parentOut, f.origin)
	if !bytes.Equal(readFrame(t, parentOut), []byte("active")) || time.Since(start) < pollInterval {
		t.Fatal("active kutilgan vaqtda kelmadi")
	}
	ended.Store(true)
	if tail, err := io.ReadAll(parentOut); err != nil || len(tail) != 0 {
		t.Fatal("409 dan keyin ortiqcha chiqish")
	}
	checkExit(t, cmd, 1, &stderr)
	if f.count.Load() != 5 {
		t.Fatal("imzolangan so'rovlar soni xato")
	}
}
