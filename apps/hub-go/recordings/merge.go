package recordings

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
)

const (
	joinedMax = 4
	joinedTTL = time.Hour
	// diskReserve birlashtirgandan keyin diskda shuncha joy qolsin: baza ham shu diskda bo‘lishi mumkin.
	diskReserve = 1 << 30
)

func diskFree(dir string) (int64, error) {
	var disk syscall.Statfs_t
	if err := syscall.Statfs(dir, &disk); err != nil {
		return 0, err
	}
	return int64(disk.Bavail) * int64(disk.Bsize), nil
}

// joinSlot hub jarayonida bir vaqtda bitta birlashtirish: bir kunlik video gigabaytlab o‘qiladi va yoziladi, bir nechtasi birga
// diskni band qilib, yuklashlarni to‘xtatib qo‘yardi.
var joinSlot = make(chan struct{}, 1)

var errJoin = &httpx.APIError{Code: "internal", Message: "Recording merge failed"}

// joined keshdagi tayyor video. viewers — shu fayl uchun `recording.view` auditi yozilgan foydalanuvchilar (audit qulfi ostida).
type joined struct {
	path, extension string
	used            time.Time
	expiry          *time.Timer
	audit           sync.Mutex
	viewers         map[string]bool
}

// joinCache birlashtirilgan videolar: ko‘pi bilan joinedMax ta, har biri oxirgi ishlatilgandan joinedTTL keyin o‘chadi. Pleyer bitta
// videoni o‘nlab bayt oralig‘i so‘rovi bilan o‘qiydi, har biriga qayta birlashtirib bo‘lmaydi.
type joinCache struct {
	mu    sync.Mutex
	files map[string]*joined
	clean bool // papka tozalangan; faqat joinSlot egasi o‘qiydi va yozadi
}

// open keshdagi videoni ochadi (yo‘q bo‘lsa nil). Ochilgan fayl keyin keshdan o‘chirilsa ham oxirigacha o‘qiladi.
func (c *joinCache) open(key string) (*joined, *os.File) {
	c.mu.Lock()
	defer c.mu.Unlock()
	j := c.files[key]
	if j == nil {
		return nil, nil
	}
	f, err := os.Open(j.path)
	if err != nil {
		c.drop(key)
		return nil, nil
	}
	j.used = time.Now()
	j.expiry.Reset(joinedTTL)
	return j, f
}

// drop mu ostida chaqiriladi.
func (c *joinCache) drop(key string) {
	j := c.files[key]
	j.expiry.Stop()
	os.Remove(j.path)
	delete(c.files, key)
}

func (c *joinCache) add(key, path, extension string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	j := &joined{path: path, extension: extension, used: time.Now(), viewers: map[string]bool{}}
	j.expiry = time.AfterFunc(joinedTTL, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		// Taymer ishga tushib qulfni kutgan paytda video yana ochilgan bo‘lishi mumkin.
		if c.files[key] == j && time.Since(j.used) >= joinedTTL {
			c.drop(key)
		}
	})
	if c.files == nil {
		c.files = map[string]*joined{}
	}
	c.files[key] = j
}

// makeRoom yangi video (bo‘laklar jami size bayt) uchun joy: eng uzoq ishlatilmagani o‘chadi. Baribir sig‘masa xato.
func (c *joinCache) makeRoom(dir string, size int64, diskFree func(string) (int64, error)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	for {
		free, err := diskFree(dir)
		if err != nil {
			return err
		}
		if len(c.files) < joinedMax && free >= size+diskReserve {
			return nil
		}
		if len(c.files) == 0 {
			return &httpx.APIError{Code: "internal", Message: "Not enough disk space to join the recording"}
		}
		oldest := ""
		for key, j := range c.files {
			if oldest == "" || j.used.Before(c.files[oldest].used) {
				oldest = key
			}
		}
		c.drop(oldest)
	}
}

// Video birlashtirilgan video: ochiq fayl (chaqiruvchi yopadi) va uning kesh kaliti (ETag).
type Video struct {
	Name, Extension, Key string
	File                 *os.File
}

// Merge GET /devices/:deviceId/recording.mp4?from=&to=&lessonId=: [from, to) oralig‘idagi tayyor bo‘laklarni vaqt tartibida bitta
// videoga ffmpeg stream-copy bilan birlashtiradi (qayta kodlamaydi — sifat o‘zgarmaydi). Bo‘lak yo‘q — 404.
// lessonID — faqat shu dars, nil — faqat darssiz (imtihon): dars va imtihon bitta videoga hech qachon qo‘shilmaydi (egasi qarori, 2026-12-25).
// localFrom — `from` so‘rovdagidek (ko‘rayotgan odamning mahalliy vaqti): fayl nomi uchun. Ruxsat OfDevice’nikidek (recording.view), har so‘rovda. ctx — so‘rovning o‘zi: mijoz ketsa birlashtirish to‘xtaydi.
func (s *Service) Merge(ctx context.Context, a *access.Actor, corr, deviceID string, lessonID *string, from, to time.Time, localFrom string) (*Video, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	work, cancel := httpx.After(ctx)
	defer cancel()
	on := audit.Target{TargetType: "device", TargetID: deviceID}
	var site string
	var hostname *string
	err := sql.ErrNoRows
	if httpx.IsUUID(deviceID) {
		err = s.DB.QueryRowContext(work, `SELECT site_id, hostname FROM devices WHERE id = $1 AND organization_id = $2`, deviceID, a.OrganizationID).Scan(&site, &hostname)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(work, s.DB, a, corr, "recording.view", on, nil)
	}
	if err != nil {
		return nil, err
	}
	if err := access.Require(work, s.DB, a, corr, "recording.view", access.Target{OrganizationID: a.OrganizationID, SiteID: &site}, on); err != nil {
		return nil, err
	}
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.QueryContext(work, `SELECT id, duration_ms FROM lesson_recordings WHERE device_id = $1 AND organization_id = $2 AND status = 'ready'
		AND started_at >= $3 AND started_at < $4 AND lesson_id IS NOT DISTINCT FROM $5::uuid ORDER BY started_at, seq`, deviceID, a.OrganizationID, from, to, lessonID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	var durations []int64 // ms, ids tartibida
	for rows.Next() {
		var id string
		var ms int64
		if err := rows.Scan(&id, &ms); err != nil {
			return nil, err
		}
		ids, durations = append(ids, id), append(durations, ms)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(strings.Join(ids, "\n")))
	key := hex.EncodeToString(sum[:])
	j, file := s.joins.open(key)
	if file == nil {
		if j, file, err = s.join(ctx, store.Dir, key, ids, durations); err != nil {
			return nil, err
		}
	}
	// Audit haqiqiy ko‘rish uchun, har foydalanuvchiga bir marta (oraliq so‘rovlari takrorlamaydi): View kabi metadata, baytsiz.
	j.audit.Lock()
	defer j.audit.Unlock()
	if !j.viewers[a.UserID] {
		work, cancel := httpx.After(ctx) // birlashtirish birinchi `work` muddatidan uzoq davom etadi
		defer cancel()
		details := map[string]any{"deviceId": deviceID, "lessonId": lessonID, "from": iso(from), "to": iso(to), "segments": len(ids)}
		if err := audit.Write(work, s.DB, audit.Entry{OrganizationID: &a.OrganizationID, SiteID: &site, ActorUserID: &a.UserID, Action: "recording.view",
			TargetType: "device", TargetID: deviceID, Result: "succeeded", Details: details}, corr); err != nil {
			file.Close()
			return nil, err
		}
		j.viewers[a.UserID] = true
	}
	name := deviceID
	if hostname != nil {
		name = *hostname
	}
	kind := "imtihon"
	if lessonID != nil {
		kind = "dars"
	}
	name += "_" + strings.NewReplacer("T", "_", ":", "-").Replace(localFrom[:len("2006-01-02T15:04")]) + "_" + kind
	return &Video{Name: name + "." + j.extension, Extension: j.extension, Key: key, File: file}, nil
}

// join bo‘laklarni bitta faylga birlashtirib keshga qo‘yadi. MP4 (H.264, .NET) va WebM (VP8, Companion) o‘z konteynerida qoladi:
// MP4 VP8 ni qabul qilmaydi.
func (s *Service) join(ctx context.Context, dir, key string, ids []string, durations []int64) (*joined, *os.File, error) {
	// concat demuxer ro‘yxati: har yo‘l bitta qo‘shtirnoqda, ichidagi ' ekranlanadi.
	var list strings.Builder
	extension, size := "", int64(0)
	for i, id := range ids {
		path := filepath.Join(dir, id)
		info, err := os.Stat(path)
		if err != nil {
			continue
		}
		size += info.Size()
		kind := extensionOf(path)
		if extension != "" && kind != extension {
			return nil, nil, &httpx.APIError{Code: "capability_unavailable", Message: "Recordings in this range use different video formats and cannot be joined"}
		}
		extension = kind
		fmt.Fprintf(&list, "file '%s'\n", strings.ReplaceAll(path, "'", `'\''`))
		// Davomiyliksiz ffmpeg har bo‘lakning oxirgi kadrini deyarli 0 ms qiladi: video qisqaradi (5:31 o‘rniga 5:10).
		if kind == MP4.Extension {
			fmt.Fprintf(&list, "duration %d.%03d\n", durations[i]/1000, durations[i]%1000)
		}
	}
	if extension == "" {
		return nil, nil, &httpx.APIError{Code: "not_found"}
	}
	ctx, cancel := context.WithTimeout(ctx, transferWindow)
	defer cancel()
	select {
	case joinSlot <- struct{}{}:
		defer func() { <-joinSlot }()
	case <-ctx.Done():
		return nil, nil, errJoin
	}
	// Navbat kutilganda shu videoni boshqa so‘rov (ijro va yuklab olish birga) tayyorlab qo‘ygan bo‘lishi mumkin.
	if j, file := s.joins.open(key); file != nil {
		return j, file, nil
	}
	out := s.MergeDir
	if out == "" {
		out = filepath.Join(os.TempDir(), "netschool-merge")
	}
	if !s.joins.clean { // oldingi jarayondan qolgan videolar
		if err := os.RemoveAll(out); err != nil {
			return nil, nil, err
		}
	}
	if err := os.MkdirAll(out, 0o700); err != nil {
		return nil, nil, err
	}
	s.joins.clean = true
	free := s.diskFree
	if free == nil {
		free = diskFree
	}
	if err := s.joins.makeRoom(out, size, free); err != nil {
		return nil, nil, err
	}
	// Konteyner turini ffmpeg fayl kengaytmasidan tanlaydi.
	temp := filepath.Join(out, ".merge-"+uuid.New()+"."+extension)
	defer os.Remove(temp)
	if err := os.WriteFile(temp+".txt", []byte(list.String()), 0o600); err != nil {
		return nil, nil, err
	}
	defer os.Remove(temp + ".txt")
	args := []string{"-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", temp + ".txt", "-c", "copy"}
	if extension == MP4.Extension {
		args = append(args, "-movflags", "+faststart")
	} else {
		args = append(args, "-fflags", "+bitexact") // WebM’ga tasodifiy UID yozilmasin: ETag qayta birlashtirilgan faylga ham mos qoladi
	}
	// Stderr nil — /dev/null (ffmpeg -loglevel error faqat xatoda chiqaradi, u ham server logiga chiqmaydi).
	if err := exec.CommandContext(ctx, "ffmpeg", append(args, temp)...).Run(); err != nil {
		return nil, nil, errJoin
	}
	path := filepath.Join(out, key+"."+extension)
	if err := os.Rename(temp, path); err != nil {
		return nil, nil, err
	}
	s.joins.add(key, path, extension)
	j, file := s.joins.open(key)
	if file == nil {
		return nil, nil, errJoin
	}
	return j, file, nil
}
