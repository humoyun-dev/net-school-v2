package receive

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestFileHashesAndKeepsHead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "f")
	body := bytes.Repeat([]byte("abc"), 200_000) // bir necha chunk
	got, err := File(bytes.NewReader(body), path, 10_000_000, 4)
	sum := sha256.Sum256(body)
	if err != nil || got.Size != int64(len(body)) || got.SHA256 != hex.EncodeToString(sum[:]) || string(got.Head) != "abca" || got.TooLarge {
		t.Fatalf("%+v %v", got, err)
	}
	if disk, _ := os.ReadFile(path); !bytes.Equal(disk, body) {
		t.Fatal("disk")
	}
	if _, err := File(bytes.NewReader(nil), path, 1, 0); !errors.Is(err, os.ErrExist) { // O_EXCL
		t.Fatalf("mavjud fayl: %v", err)
	}
}

// Chegaradan oshganda tana oxirigacha o‘qiladi (mijoz javobni olsin), lekin diskka faqat chegaragacha yozilmaydi.
func TestFileTooLargeDrainsWithoutWriting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "f")
	r := &countingReader{r: bytes.NewReader(make([]byte, 1_000_000))}
	got, err := File(r, path, 1000, 0)
	if err != nil || !got.TooLarge || got.Size != 1_000_000 || r.n != 1_000_000 {
		t.Fatalf("%+v read=%d %v", got, r.n, err)
	}
	if info, _ := os.Stat(path); info.Size() > 1000+chunk {
		t.Fatalf("diskka ko‘p yozildi: %d", info.Size())
	}
}

type countingReader struct {
	r io.Reader
	n int
}

func (c *countingReader) Read(p []byte) (int, error) { n, err := c.r.Read(p); c.n += n; return n, err }

func TestFileReadErrorIsReturned(t *testing.T) {
	boom := errors.New("uzildi")
	if _, err := File(io.MultiReader(bytes.NewReader([]byte("ab")), errReader{boom}), filepath.Join(t.TempDir(), "f"), 100, 0); !errors.Is(err, boom) {
		t.Fatalf("%v", err)
	}
}

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }

// Bazadagi `ready` faqat diskka tushgan faylga yoziladi: fsync butun fayl yozilgach, yopishdan oldin; xatosi yuklash xatosi.
func TestFileIsForcedToDisk(t *testing.T) {
	defer func(old func(*os.File) error) { syncFile = old }(syncFile)
	boom := errors.New("disk")
	for _, want := range []error{nil, boom} {
		var synced int64
		syncFile = func(f *os.File) error {
			info, err := f.Stat() // yopilgan faylda xato
			if err != nil {
				t.Fatal(err)
			}
			synced = info.Size()
			return want
		}
		if _, err := File(bytes.NewReader([]byte("abc")), filepath.Join(t.TempDir(), "f"), 100, 0); !errors.Is(err, want) || synced != 3 {
			t.Fatalf("%v, diskka %d bayt", err, synced)
		}
	}
}
