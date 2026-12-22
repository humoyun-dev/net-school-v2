package software

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// Imzo yoki tana buzilgan paket rad etiladi (bundle.ts bilan bir xil format: NSUPDATE1, manifest, imzo, zip).
func TestReadBundle(t *testing.T) {
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	other, _, _ := ed25519.GenerateKey(nil)
	zip := []byte("zip tanasi")
	sum := sha256.Sum256(zip)
	manifest := fmt.Sprintf(`{"purpose":"netschool-companion-update","version":"9.0.0","sequence":9,"arch":"amd64","size":%d,"sha256":"%s"}`,
		len(zip), hex.EncodeToString(sum[:]))
	head := "NSUPDATE1\n" + manifest + "\n" + base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(manifest))) + "\n"
	for name, c := range map[string]struct {
		file string
		key  ed25519.PublicKey
		ok   bool
	}{
		"to‘g‘ri":       {head + string(zip), pub, true},
		"begona kalit":  {head + string(zip), other, false},
		"buzilgan tana": {head + "zip tanasI", pub, false},
		"ortiqcha bayt": {head + string(zip) + "x", pub, false},
		"sarlavhasiz":   {"NSUPDATE1\n" + manifest, pub, false},
	} {
		path := filepath.Join(t.TempDir(), "p.nsu")
		if err := os.WriteFile(path, []byte(c.file), 0o600); err != nil {
			t.Fatal(err)
		}
		m, ok, err := ReadBundle(path, base64.StdEncoding.EncodeToString(c.key))
		if err != nil || ok != c.ok || ok && (m.Version != "9.0.0" || m.OS != "windows" || m.Arch != "amd64") {
			t.Errorf("%s: %+v %v %v", name, m, ok, err)
		}
	}
}
