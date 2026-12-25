package software

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"slices"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// bundle.ts: imzoli yangilanish paketi (format: apps/companion/scripts/bundle.mjs). Hal qiluvchi tekshiruv kompyuterda
// (helper ichidagi kalit bilan); bu yerda noto‘g‘ri fayl darhol rad etiladi.
var bundleMagic = []byte("NSUPDATE1\n")

const maxHeader = 4096

// Manifest yangilanish manifestining hubga kerakli maydonlari.
type Manifest struct {
	Version, OS, Arch string
	Sequence          int64
}

// ReadBundle ok=false — format, imzo yoki butunlik mos emas. publicKey xom 32 bayt, base64. Xato faqat o‘qish xatosi.
func ReadBundle(path, publicKey string) (Manifest, bool, error) {
	var none Manifest
	file, err := os.Open(path)
	if err != nil {
		return none, false, err
	}
	defer file.Close()
	head := make([]byte, maxHeader)
	if _, err := io.ReadFull(file, head); err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return none, false, err
	}
	first := bytes.IndexByte(head, '\n')
	second, third := -1, -1
	if first >= 0 {
		if i := bytes.IndexByte(head[first+1:], '\n'); i >= 0 {
			second = first + 1 + i
			if j := bytes.IndexByte(head[second+1:], '\n'); j >= 0 {
				third = second + 1 + j
			}
		}
	}
	if !bytes.HasPrefix(head, bundleMagic) || third < 0 {
		return none, false, nil
	}
	manifest := head[first+1 : second]
	key, err := base64.StdEncoding.DecodeString(publicKey)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return none, false, nil
	}
	signature, err := base64.StdEncoding.DecodeString(string(head[second+1 : third]))
	if err != nil || !ed25519.Verify(key, manifest, signature) {
		return none, false, nil
	}
	m, size, sum, ok := parseManifest(manifest)
	if !ok {
		return none, false, nil
	}
	if _, err := file.Seek(int64(third+1), io.SeekStart); err != nil {
		return none, false, err
	}
	hash := sha256.New()
	got, err := io.Copy(hash, file)
	if err != nil {
		return none, false, err
	}
	return m, got == size && hex.EncodeToString(hash.Sum(nil)) == sum, nil
}

func parseManifest(raw []byte) (m Manifest, size int64, sum string, ok bool) {
	var b httpx.Body
	if json.Unmarshal(raw, &b) != nil || b == nil {
		return
	}
	if purpose, valid := b.Str("purpose"); !valid || purpose != "netschool-companion-update" {
		return
	}
	if m.Version, ok = b.Text("version", 1, 50); !ok {
		return
	}
	sequence, valid := httpx.Int(b["sequence"])
	if !valid || sequence <= 0 {
		return m, 0, "", false
	}
	m.Sequence = sequence
	if m.Arch, ok = b.Str("arch"); !ok || m.Arch != "amd64" && m.Arch != "arm64" {
		return m, 0, "", false
	}
	// os maydonsiz eski paket Windows hisoblanadi.
	m.OS = "windows"
	if _, present := b["os"]; present {
		if m.OS, ok = b.Str("os"); !ok || !slices.Contains([]string{"windows", "linux", "darwin"}, m.OS) {
			return m, 0, "", false
		}
	}
	size, ok = httpx.Int(b["size"])
	if !ok || size <= 0 {
		return m, 0, "", false
	}
	sum, ok = b.Str("sha256")
	return m, size, sum, ok && httpx.IsSHA256Hex(sum)
}
