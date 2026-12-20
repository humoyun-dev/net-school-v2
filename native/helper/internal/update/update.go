// Package update NetSchool'ning o'zini markazdan yangilash (ADR 0021): hub tarqatgan paketni helper ichiga yig'ilgan
// ochiq kalit bilan tekshiradi, faqat SYSTEM yozadigan katalogga ochadi va paketdagi o'rnatuvchini ishga tushiradi.
// Maxfiy kalit hub'da ham, repo'da ham yo'q, shuning uchun hub egallansa ham begona kod o'rnatilmaydi.
//
// Format (apps/companion/scripts/bundle.mjs): `NSUPDATE1\n<manifest JSON>\n<base64 imzo>\n<zip>`.
package update

import (
	"archive/zip"
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/humoyun-dev/net-school/native/helper/internal/atomicfile"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
)

// Reliz skripti `-ldflags -X` bilan yozadi; bo'sh bo'lsa (dev build) o'zini yangilash o'chiq.
var (
	PublicKey string
	Sequence  string
)

const (
	magic = "NSUPDATE1"
	// Purpose shu kalit bilan imzolangan boshqa narsa yangilanish sifatida o'tmasin.
	Purpose = "netschool-companion-update"

	maxHeader = 4 << 10
	maxFiles  = 5000
	maxBytes  = 2 << 30
)

type Manifest struct {
	Purpose  string `json:"purpose"`
	Version  string `json:"version"`
	Sequence int64  `json:"sequence"`
	Arch     string `json:"arch"`
	// OS windows|linux|darwin; yo'q bo'lsa windows (eski paketlar).
	OS     string `json:"os,omitempty"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// Refused paket qabul qilinmadi; Code hub'ga natija kodi.
type Refused struct{ Code string }

func (e *Refused) Error() string { return "yangilanish rad etildi: " + e.Code }

// ErrDeferred hozir o'rnatilmaydi (dars boshlangan yoki amal bekor qilingan): keyin qayta uriniladi.
var ErrDeferred = errors.New("yangilanish keyinga qoldirildi")

// Result software.Result bilan bir xil maydonlar.
type Result struct {
	Outcome string
	Code    string
}

func failed(code string) Result { return Result{Outcome: "failed", Code: code} }

// ParseKey base64'dagi 32 baytlik Ed25519 ochiq kalit.
func ParseKey(s string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("yangilanish kaliti yaroqsiz")
	}
	return raw, nil
}

// Own shu binary'ning kaliti va tartib raqami; ok false — o'zini yangilay olmaydi.
func Own() (key ed25519.PublicKey, sequence int64, ok bool) {
	key, err := ParseKey(PublicKey)
	if err != nil {
		return nil, 0, false
	}
	sequence, err = strconv.ParseInt(Sequence, 10, 64)
	return key, sequence, err == nil && sequence > 0
}

// Verify imzo, maqsad, arxitektura, OS (goos — runtime.GOOS), tartib raqami va zip'ning butunligini tekshiradi;
// offset — zip boshlanishi.
func Verify(path string, key ed25519.PublicKey, own int64, arch, goos string) (Manifest, int64, error) {
	var m Manifest
	f, err := os.Open(path)
	if err != nil {
		return m, 0, err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, maxHeader)
	var lines [3][]byte
	offset := int64(0)
	for i := range lines {
		line, err := r.ReadSlice('\n')
		if err != nil {
			return m, 0, &Refused{"bad_signature"}
		}
		offset += int64(len(line))
		lines[i] = append([]byte(nil), line[:len(line)-1]...)
	}
	signature, err := base64.StdEncoding.DecodeString(string(lines[2]))
	// Imzo JSON o'qilishidan OLDIN, aynan shu baytlar ustida.
	if string(lines[0]) != magic || err != nil || !ed25519.Verify(key, lines[1], signature) {
		return m, 0, &Refused{"bad_signature"}
	}
	if err := json.Unmarshal(lines[1], &m); err != nil || m.Purpose != Purpose {
		return m, 0, &Refused{"bad_signature"}
	}
	if m.Arch != arch {
		return m, 0, &Refused{"wrong_arch"}
	}
	packageOS := m.OS
	if packageOS == "" {
		packageOS = "windows"
	}
	if packageOS != goos || (goos != "windows" && goos != "linux" && goos != "darwin") {
		return m, 0, &Refused{"wrong_os"}
	}
	// Eski (zaifligi bo'lgan) imzoli paketni qayta tarqatib bo'lmaydi.
	if m.Sequence <= own {
		return m, 0, &Refused{"not_newer"}
	}
	info, err := f.Stat()
	if err != nil {
		return m, 0, err
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, io.NewSectionReader(f, offset, info.Size()-offset)); err != nil {
		return m, 0, err
	}
	if info.Size()-offset != m.Size || hex.EncodeToString(hash.Sum(nil)) != m.SHA256 {
		return m, 0, &Refused{"checksum_mismatch"}
	}
	return m, offset, nil
}

// Extract tekshirilgan zip'ni yangi dir'ga ochadi; katalogdan tashqariga yo'l berilmaydi.
func Extract(path string, offset, size int64, dir string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	z, err := zip.NewReader(io.NewSectionReader(f, offset, size), size)
	if err != nil {
		return err
	}
	if len(z.File) > maxFiles {
		return errors.New("paketda fayl juda ko'p")
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	left := int64(maxBytes)
	for _, entry := range z.File {
		// Windows ajratuvchisi, disk harfi va NTFS oqimi ham rad etiladi.
		if strings.ContainsAny(entry.Name, `\:`) || !filepath.IsLocal(filepath.FromSlash(entry.Name)) {
			return fmt.Errorf("paketdagi yo'l yaroqsiz: %q", entry.Name)
		}
		target := filepath.Join(dir, filepath.FromSlash(entry.Name))
		// Havola orqali dir'dan tashqariga yozilmasligi uchun ota papkalar zanjirida havola bo'lmasin.
		if err := noSymlinkParents(dir, target); err != nil {
			return err
		}
		if strings.HasSuffix(entry.Name, "/") {
			if err := os.MkdirAll(target, 0o700); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return err
		}
		n, err := writeEntry(entry, target, left)
		if err != nil {
			return err
		}
		left -= n
	}
	return nil
}

// noSymlinkParents dir'dan target'ning ota papkasigacha bo'lgan har bir mavjud bo'lakda havola yo'qligini tekshiradi.
func noSymlinkParents(dir, target string) error {
	rel, err := filepath.Rel(dir, filepath.Dir(target))
	if err != nil {
		return err
	}
	cur := dir
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return fmt.Errorf("paket havola orqali yozmoqchi: %q", cur)
		}
	}
	return nil
}

// linkTarget nisbiy, `..`siz maqsadni qaytaradi (zanjirli havola bilan tashqariga chiqib bo'lmasin);
// macOS Electron havolalari faqat `A` va `Versions/Current/...` ko'rinishida.
func linkTarget(raw string) (string, error) {
	if raw == "" || strings.ContainsAny(raw, "\\\x00") || strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("havola maqsadi yaroqsiz: %q", raw)
	}
	for _, part := range strings.Split(raw, "/") {
		if part == ".." {
			return "", fmt.Errorf("havola maqsadi yaroqsiz: %q", raw)
		}
	}
	return raw, nil
}

func writeEntry(entry *zip.File, target string, left int64) (int64, error) {
	in, err := entry.Open()
	if err != nil {
		return 0, err
	}
	defer in.Close()
	perm := fs.FileMode(0o700)
	// Faqat Unix yaratuvchisi (3) rejimi hisobga olinadi, boshqa yaratuvchilarda 0o700 qoladi.
	if entry.CreatorVersion>>8 == 3 { // setuid/setgid/sticky tashlanadi
		perm = 0o644
		if entry.Mode().Perm()&0o111 != 0 {
			perm = 0o755
		}
	}
	if entry.Mode()&fs.ModeSymlink != 0 {
		if runtime.GOOS == "windows" {
			return 0, fmt.Errorf("Windows'da havola yozuvi rad etiladi: %q", entry.Name)
		}
		raw, err := io.ReadAll(io.LimitReader(in, 4<<10+1))
		if err != nil {
			return 0, err
		}
		if len(raw) > 4<<10 {
			return 0, fmt.Errorf("havola maqsadi juda uzun: %q", entry.Name)
		}
		to, err := linkTarget(string(raw))
		if err != nil {
			return 0, err
		}
		return int64(len(raw)), os.Symlink(to, target)
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return 0, err
	}
	// umask (masalan 077) ijro bitini olib tashlamasin.
	if err := out.Chmod(perm); err != nil {
		out.Close()
		return 0, err
	}
	n, err := io.Copy(out, io.LimitReader(in, left+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > left {
		err = errors.New("paket ochilganda juda katta")
	}
	return n, err
}

// Pending o'rnatuvchi ishga tushishidan oldin yoziladi: natijani keyin qaysi helper tirik qolsa o'sha aytadi.
type Pending struct {
	ID       string `json:"id"`
	Sequence int64  `json:"sequence"`
}

// Result shu tartib raqamli helper ishlayotgan bo'lsa yangilandi, aks holda eskisi qaytgan.
func (p Pending) Result(own int64) Result {
	if own == p.Sequence {
		return Result{Outcome: "done"}
	}
	return failed("rolled_back")
}

func ReadPending(path string) (Pending, error) {
	var p Pending
	raw, err := os.ReadFile(path)
	if err != nil {
		return p, err
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return p, err
	}
	if p.ID == "" || p.Sequence <= 0 {
		return p, errors.New("yangilanish yozuvi yaroqsiz")
	}
	return p, nil
}

// SignalAlive hub javobini bildiradi. Faqat o'rnatuvchi shu raqamni qabul qilganida true qaytadi.
func SignalAlive(path string, sequence int64) (bool, error) {
	seq := strconv.FormatInt(sequence, 10)
	raw, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	switch string(raw) {
	case "accepted:" + seq:
		err := atomicfile.SyncParent(path)
		return err == nil, err
	case seq:
		return false, nil
	}
	return false, atomicfile.Write(path, []byte(seq))
}

// AcceptAlive faqat ishlayotgan reliz raqami mos kelganda yakuniy tasdiqni yozadi.
func AcceptAlive(path string, sequence int64) (bool, error) {
	seq := strconv.FormatInt(sequence, 10)
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil || string(raw) != seq {
		return false, err
	}
	if err := atomicfile.Publish(path, []byte("accepted:"+seq)); err != nil {
		return false, err
	}
	// Ko'rinib bo'lgan tasdiqdan keyin rollback qilish mumkin emas. Helper ham katalogni sinxronlaydi.
	return true, atomicfile.SyncParent(path)
}

type Deps struct {
	Key  ed25519.PublicKey
	Own  int64
	Arch string
	OS   string // runtime.GOOS
	// Dir paket ochiladigan katalog, Pending yozuvi fayli (ikkalasi helper ma'lumot katalogida).
	Dir, Pending string
	// StillWanted o'rnatishdan bevosita oldin hub'dan qayta so'raydi (yuklash davomida dars boshlangan bo'lishi mumkin).
	StillWanted func(context.Context) (bool, error)
	// Install paketdagi o'rnatuvchini ishga tushiradi va tugashini kutadi. U xizmatni to'xtatadi, shuning uchun
	// ctx bekor bo'lishi uni o'ldirmasligi kerak.
	Install func(dir string) error
}

// Apply yuklangan paketni o'rnatadi. Muvaffaqiyatda bu jarayon to'xtatiladi va natija qaytmaydi (ctx bekor).
func Apply(ctx context.Context, id, path string, d Deps) (Result, error) {
	m, offset, err := Verify(path, d.Key, d.Own, d.Arch, d.OS)
	var refused *Refused
	if errors.As(err, &refused) {
		return failed(refused.Code), nil
	}
	if err != nil {
		return Result{}, err
	}
	if err := Extract(path, offset, m.Size, d.Dir); err != nil {
		return failed("bad_package"), nil
	}
	if _, err := os.Stat(filepath.Join(d.Dir, layout.HelperExeName(d.OS))); err != nil {
		return failed("bad_package"), nil
	}
	wanted, err := d.StillWanted(ctx)
	if err != nil {
		return Result{}, err
	}
	if !wanted {
		return Result{}, ErrDeferred
	}
	raw, err := json.Marshal(Pending{ID: id, Sequence: m.Sequence})
	if err != nil {
		return Result{}, err
	}
	if err := atomicfile.Write(d.Pending, raw); err != nil {
		return Result{}, err
	}
	// Chiqish xatosi muhim emas: bu yerga yetib, biz hali tirik bo'lsak, yangilanmagan.
	_ = d.Install(d.Dir)
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	_ = os.Remove(d.Pending)
	return failed("install_failed"), nil
}
