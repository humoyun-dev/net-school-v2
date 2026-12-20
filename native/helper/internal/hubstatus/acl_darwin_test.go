package hubstatus

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// Amaldagi macOS o'rnatish yo'lining ota kataloglari faqat o'qiladi. NetSchool katalogi ochilmaydi.
func TestDarwinDeploymentParents(t *testing.T) {
	fd, err := rootDir("/Library/Application Support")
	if err != nil {
		t.Fatal(err)
	}
	unix.Close(fd)
}

// Faqat vaqtinchalik test katalogining ACL'i o'zgartiriladi.
func TestDarwinExtendedACL(t *testing.T) {
	dir := t.TempDir()
	f, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := checkACL(int(f.Fd())); err != nil {
		if errors.Is(err, unix.ENOTSUP) {
			t.Skip("vaqtinchalik fayl tizimi ACL'ni qo'llamaydi")
		}
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/chmod", "+a", "everyone allow add_file", dir)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	if out, err := cmd.CombinedOutput(); err != nil {
		if strings.Contains(string(out), "Operation not supported") {
			t.Skip("vaqtinchalik fayl tizimi kengaytirilgan ACL yozishga yaroqsiz")
		}
		t.Fatalf("%v: %s", err, out)
	}
	if err := checkACL(int(f.Fd())); err == nil {
		t.Fatal("kengaytirilgan ACL qabul qilindi")
	}
}
