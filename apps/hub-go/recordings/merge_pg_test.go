package recordings

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// piece tayyor darssiz bo‘lak (1 daqiqalik): qator va arxiv fayli.
func (f *fixture) piece(t *testing.T, device string, seq int64, start time.Time, body []byte) {
	t.Helper()
	var id string
	if err := f.DB.QueryRow(`INSERT INTO lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
		VALUES ($1, $2, $3, $4, $5, 60000, $6, $7, 'ready', $5) RETURNING id`, f.Org, f.Site, device, seq, start, len(body), sum(body)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.dir, id), body, 0o600); err != nil {
		t.Fatal(err)
	}
}

// fakeFFmpeg PATH dagi soxta ffmpeg: har ishga tushishni jurnalga yozadi, chiqish faylini ochib `seconds` kutadi, so‘ng ro‘yxatdagi
// bo‘laklarni ketma-ket qo‘shadi. Qaytgan funksiya jurnal qatorlarini beradi.
func fakeFFmpeg(t *testing.T, seconds string) (runs func() []string) {
	t.Helper()
	bin, log := t.TempDir(), filepath.Join(t.TempDir(), "log")
	script := `#!/bin/sh
echo "start $*" >> '` + log + `'
while [ $# -gt 1 ]; do [ "$1" = -i ] && list=$2; shift; done
: > "$1"
sleep ` + seconds + `
cp "$list" "${0%/*}/list"
sed -n "s/^file '\(.*\)'$/\1/p" "$list" | while read -r piece; do cat "$piece" >> "$1"; done
echo end >> '` + log + `'
`
	if err := os.WriteFile(filepath.Join(bin, "ffmpeg"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	return func() []string {
		raw, _ := os.ReadFile(log)
		return strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	}
}

func starts(runs []string) (n int) {
	for _, line := range runs {
		if strings.HasPrefix(line, "start ") {
			n++
		}
	}
	return n
}

func names(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

// server recording.mp4 yo‘lini haqiqiy TLS va HTTP/2 serverida (ishlab chiqarishdagidek), berilgan o‘qish va yozish muddati bilan ochadi.
// Kesh papkasi standart: <temp>/netschool-merge.
func (f *fixture) server(t *testing.T, limit time.Duration) (client *http.Client, videoURL string) {
	t.Helper()
	mux := http.NewServeMux()
	for _, route := range Routes(Deps{DB: f.DB, Now: f.svc.Now, Store: f.svc.Store}) {
		mux.HandleFunc(route.Method+" "+route.Pattern, func(w http.ResponseWriter, r *http.Request) {
			route.Handle(&httpx.Ctx{W: w, R: r, DB: f.DB, Actor: f.admin(), CorrelationID: "corr"})
		})
	}
	server := httptest.NewUnstartedServer(mux)
	server.EnableHTTP2 = true
	server.Config.ReadTimeout, server.Config.WriteTimeout = limit, limit
	server.StartTLS()
	t.Cleanup(server.Close)
	q := url.Values{"from": {lessonStart.Format(time.RFC3339)}, "to": {clock.Format(time.RFC3339)}}
	return server.Client(), server.URL + "/api/v1/devices/" + f.device.ID + "/recording.mp4?" + q.Encode()
}

func fetch(t *testing.T, client *http.Client, method, url, byteRange string) (*http.Response, string) {
	t.Helper()
	r, _ := http.NewRequestWithContext(t.Context(), method, url, nil)
	if byteRange != "" {
		r.Header.Set("Range", byteRange)
	}
	res, err := client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil || res.ProtoMajor != 2 {
		t.Fatalf("%s: %v", res.Proto, err)
	}
	return res, string(body)
}

const viewAudits = `SELECT count(*) FROM audit_events WHERE action = 'recording.view' AND result = 'succeeded'`

func TestMergedVideoIsSeekableCachedAndAuditedOnce(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	f := newFixture(t)
	runs := fakeFFmpeg(t, "1") // server muddatidan uzoq
	stale := filepath.Join(os.TempDir(), "netschool-merge", "eski.mp4")
	os.MkdirAll(filepath.Dir(stale), 0o700)
	os.WriteFile(stale, nil, 0o600)
	f.piece(t, f.device.ID, 1, lessonStart.Add(11*time.Minute), append(mp4(), "ikki"...))
	f.piece(t, f.device.ID, 0, lessonStart.Add(10*time.Minute), append(mp4(), "bir"...))
	want := string(mp4()) + "bir" + string(mp4()) + "ikki"
	client, video := f.server(t, 300*time.Millisecond)

	res, body := fetch(t, client, "GET", video, "")
	h := res.Header
	if res.StatusCode != 200 || body != want || h.Get("Content-Type") != "video/mp4" || h.Get("Content-Disposition") != "inline; filename*=UTF-8''pc_"+lessonStart.Format("2006-01-02_15-04")+"_imtihon.mp4" ||
		h.Get("Accept-Ranges") != "bytes" || len(h.Get("ETag")) != 66 || h.Get("Content-Length") != fmt.Sprint(len(want)) {
		t.Fatalf("to‘liq: %d %q %v", res.StatusCode, body, h)
	}
	if !strings.Contains(runs()[0], "-c copy -movflags +faststart ") {
		t.Fatalf("ffmpeg: %s", runs()[0])
	}
	// Har bo‘lakning davomiyligi aniq beriladi: aks holda oxirgi kadri yo‘qolib, video qisqaradi.
	bin, _, _ := strings.Cut(os.Getenv("PATH"), ":")
	if list, err := os.ReadFile(filepath.Join(bin, "list")); err != nil || strings.Count(string(list), "\nduration 60.000\n") != 2 {
		t.Fatalf("davomiylik: %q %v", list, err)
	}
	if part, body := fetch(t, client, "GET", video, "bytes=4-7"); part.StatusCode != 206 || body != want[4:8] || part.Header.Get("ETag") != h.Get("ETag") ||
		part.Header.Get("Content-Range") != fmt.Sprintf("bytes 4-7/%d", len(want)) {
		t.Fatalf("oraliq: %d %q %v", part.StatusCode, body, part.Header)
	}
	if part, _ := fetch(t, client, "GET", video, "bytes=100000-"); part.StatusCode != 416 {
		t.Fatalf("fayldan tashqari: %d", part.StatusCode)
	}
	if head, body := fetch(t, client, "HEAD", video, ""); head.StatusCode != 200 || body != "" || head.ContentLength != int64(len(want)) {
		t.Fatalf("HEAD: %d %q %d", head.StatusCode, body, head.ContentLength)
	}
	if n := starts(runs()); n != 1 {
		t.Fatalf("ffmpeg %d marta ishladi", n)
	}
	if n := f.count(t, viewAudits); n != 1 {
		t.Fatalf("audit: %d", n)
	}
	if got := names(t, filepath.Dir(stale)); len(got) != 1 || got[0] != strings.Trim(h.Get("ETag"), `"`)+".mp4" {
		t.Fatalf("kesh papkasi: %v", got)
	}
}

// Birlashtirish httpx.Work (30 s) va serverning 10 s muddatidan uzoq davom etsa ham video va audit yoziladi.
func TestMergeLongerThanTheWorkTimeout(t *testing.T) {
	if testing.Short() {
		t.Skip("31 s davom etadi")
	}
	t.Setenv("TMPDIR", t.TempDir())
	f := newFixture(t)
	fakeFFmpeg(t, "31")
	f.piece(t, f.device.ID, 0, lessonStart.Add(10*time.Minute), mp4())
	client, video := f.server(t, 10*time.Second)
	if res, body := fetch(t, client, "GET", video, ""); res.StatusCode != 200 || body != string(mp4()) {
		t.Fatalf("%d %q", res.StatusCode, body)
	}
	if n := f.count(t, viewAudits); n != 1 {
		t.Fatalf("audit: %d", n)
	}
}

func (f *fixture) merge(ctx context.Context, a *access.Actor, device string, from, to time.Time) (string, error) {
	video, err := f.svc.Merge(ctx, a, "corr", device, nil, from, to, iso(from))
	if err != nil {
		return "", err
	}
	defer video.File.Close()
	_, err = io.Copy(io.Discard, video.File)
	return video.Name, err
}

func TestMergePermissionAuditAndEmptyRange(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	runs := fakeFFmpeg(t, "0")
	f.piece(t, f.device.ID, 0, lessonStart, mp4())
	second := &access.Actor{UserID: f.SiteAdmin, OrganizationID: f.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: f.Org, SiteID: &f.Site}}}
	for _, a := range []*access.Actor{f.admin(), second, f.admin(), second} {
		if _, err := f.merge(ctx, a, f.device.ID, lessonStart, clock); err != nil {
			t.Fatal(err)
		}
	}
	if n := f.count(t, `SELECT count(DISTINCT actor_user_id) FROM audit_events WHERE action = 'recording.view'`); n != 2 || f.count(t, viewAudits) != 2 {
		t.Fatalf("har admin bir marta: %d", n)
	}
	// Tayyor video keshda bo‘lsa ham ruxsat har so‘rovda tekshiriladi.
	teacher := &access.Actor{UserID: f.Teacher, OrganizationID: f.Org, RoomIDs: []string{f.Room}, Assignments: []access.Assignment{{Role: "teacher", OrganizationID: f.Org, SiteID: &f.Site}}}
	if _, err := f.merge(ctx, teacher, f.device.ID, lessonStart, clock); !errors.Is(err, access.ErrDenied) {
		t.Fatalf("o‘qituvchi: %v", err)
	}
	if _, err := f.merge(ctx, f.admin(), f.Device(t, f.Room, &clock), lessonStart, clock); code(err) != "not_found" {
		t.Fatalf("bo‘sh oraliq: %v", err)
	}
	if n := starts(runs()); n != 1 {
		t.Fatalf("ffmpeg: %d", n)
	}
}

// Companion’ning WebM bo‘laklari WebM bo‘lib qoladi; aralash oraliq jimgina qayta kodlanmaydi.
func TestMergeKeepsTheContainer(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	runs := fakeFFmpeg(t, "0")
	f.piece(t, f.device.ID, 0, lessonStart, webm)
	f.piece(t, f.device.ID, 1, lessonStart.Add(time.Minute), webm)
	f.piece(t, f.device.ID, 2, lessonStart.Add(time.Hour), mp4())
	video, err := f.svc.Merge(ctx, f.admin(), "corr", f.device.ID, nil, lessonStart, lessonStart.Add(time.Hour), iso(lessonStart))
	if err != nil || video.Name != "pc_"+lessonStart.Format("2006-01-02_15-04")+"_imtihon.webm" || video.Extension != "webm" {
		t.Fatalf("webm: %+v %v", video, err)
	}
	video.File.Close()
	if line := runs()[0]; strings.Contains(line, "movflags") || !strings.HasSuffix(line, ".webm") || !strings.Contains(line, "-c copy -fflags +bitexact ") {
		t.Fatalf("ffmpeg: %s", line)
	}
	if _, err := f.merge(ctx, f.admin(), f.device.ID, lessonStart, lessonStart.Add(2*time.Hour)); code(err) != "capability_unavailable" {
		t.Fatalf("aralash: %v", err)
	}
	if n := starts(runs()); n != 1 {
		t.Fatalf("aralash oraliqda ffmpeg ishladi: %d", n)
	}
}

// Haqiqiy ffmpeg har ikki konteynerda ham bo‘laklarni qayta kodlashsiz birlashtiradi (ffmpeg bo‘lmagan muhitda o‘tkazib yuboriladi).
func TestMergeWithRealFFmpeg(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg yo‘q: haqiqiy birlashtirish sinalmadi")
	}
	for extension, codec := range map[string]string{"mp4": "libx264", "webm": "libvpx"} {
		t.Run(extension, func(t *testing.T) {
			f := newFixture(t)
			tmp := filepath.Join(t.TempDir(), "piece."+extension)
			if out, err := exec.Command("ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=1:size=128x96:rate=5",
				"-c:v", codec, "-pix_fmt", "yuv420p", tmp).CombinedOutput(); err != nil {
				t.Skipf("%s kodlovchisi yo‘q: %v %s", codec, err, out)
			}
			body, err := os.ReadFile(tmp)
			if err != nil {
				t.Fatal(err)
			}
			f.piece(t, f.device.ID, 0, lessonStart, body)
			f.piece(t, f.device.ID, 1, lessonStart.Add(time.Minute), body)
			video, err := f.svc.Merge(t.Context(), f.admin(), "corr", f.device.ID, nil, lessonStart, clock, iso(lessonStart))
			if err != nil {
				t.Fatal(err)
			}
			defer video.File.Close()
			info, err := video.File.Stat()
			if err != nil || video.Extension != extension || info.Size() <= int64(len(body)) || extensionOf(video.File.Name()) != extension {
				t.Fatalf("%+v %v", video, err)
			}
		})
	}
}

func TestMergeStopsWhenTheClientLeaves(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	f := newFixture(t)
	runs := fakeFFmpeg(t, "20")
	f.piece(t, f.device.ID, 0, lessonStart, mp4())
	client, video := f.server(t, 10*time.Second)
	ctx, leave := context.WithCancel(t.Context())
	defer leave()
	r, _ := http.NewRequestWithContext(ctx, "GET", video, nil)
	done := make(chan error, 1)
	go func() {
		_, err := client.Do(r)
		done <- err
	}()
	for starts(runs()) == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	// Navbatda kutayotgan ikkinchi mijoz ham ketishi mumkin: u ffmpeg’ni umuman boshlamaydi.
	waiting, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if _, err := f.merge(waiting, f.admin(), f.device.ID, lessonStart, clock); err == nil || starts(runs()) != 1 {
		t.Fatalf("navbat kutilmadi: %v", err)
	}
	leave()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	dir := filepath.Join(os.TempDir(), "netschool-merge")
	for deadline := time.Now().Add(5 * time.Second); len(names(t, dir)) != 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("ffmpeg to‘xtatilmadi yoki qoldiq bor: %v", names(t, dir))
		}
	}
	if n := f.count(t, viewAudits); n != 0 || starts(runs()) != 1 {
		t.Fatalf("ko‘rilmagan video auditda: %d, ffmpeg: %v", n, runs())
	}
}

// Hub to‘xtayotganda so‘rov konteksti bekor bo‘ladi, mijoz esa hali ulangan: 0 baytli "muvaffaqiyatli" video emas, xato oladi.
func TestInterruptedMergeAnswersAnError(t *testing.T) {
	f := newFixture(t)
	f.piece(t, f.device.ID, 0, lessonStart, mp4())
	joinSlot <- struct{}{}
	defer func() { <-joinSlot }()
	ctx, stop := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer stop()
	q := url.Values{"from": {lessonStart.Format(time.RFC3339)}, "to": {clock.Format(time.RFC3339)}}
	r := httptest.NewRequestWithContext(ctx, "GET", "/api/v1/devices/"+f.device.ID+"/recording.mp4?"+q.Encode(), nil)
	r.SetPathValue("deviceId", f.device.ID)
	w := httptest.NewRecorder()
	for _, route := range Routes(Deps{DB: f.DB, Now: f.svc.Now, Store: f.svc.Store}) {
		if strings.HasSuffix(route.Pattern, "/recording.mp4") {
			route.Handle(&httpx.Ctx{W: w, R: r, DB: f.DB, Actor: f.admin(), CorrelationID: "corr"})
		}
	}
	if w.Code != http.StatusInternalServerError || w.Body.Len() == 0 {
		t.Fatalf("%d %q", w.Code, w.Body)
	}
}

func TestMergeRunsOneAtATimeAndOnlyOnce(t *testing.T) {
	f := newFixture(t)
	runs := fakeFFmpeg(t, "0.3")
	other := f.Device(t, f.Room, &clock)
	f.piece(t, f.device.ID, 0, lessonStart, mp4())
	f.piece(t, other, 0, lessonStart, mp4())
	done := make(chan error)
	devices := []string{f.device.ID, other, f.device.ID, other} // ijro va yuklab olish birga
	for _, device := range devices {
		go func() {
			_, err := f.merge(t.Context(), f.admin(), device, lessonStart, clock)
			done <- err
		}()
	}
	for range devices {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	got := runs()
	if len(got) != 4 || got[1] != "end" || got[3] != "end" {
		t.Fatalf("ikki video ketma-ket, bir martadan birlashishi kerak: %v", got)
	}
}

func TestMergeKeepsFourMostRecentlyUsed(t *testing.T) {
	f := newFixture(t)
	runs := fakeFFmpeg(t, "0")
	view := func(minute int) {
		t.Helper()
		from := lessonStart.Add(time.Duration(minute) * time.Minute)
		if _, err := f.merge(t.Context(), f.admin(), f.device.ID, from, from.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	for i := range 5 {
		f.piece(t, f.device.ID, int64(i), lessonStart.Add(time.Duration(i)*time.Minute), mp4())
	}
	for _, minute := range []int{0, 1, 2, 3, 0, 4} { // 4 uchun joy: eng uzoq ishlatilmagani — 1
		view(minute)
	}
	if n := len(names(t, f.svc.MergeDir)); n != 4 || starts(runs()) != 5 {
		t.Fatalf("fayllar: %d, ffmpeg: %d", n, starts(runs()))
	}
	view(0)
	if n := starts(runs()); n != 5 {
		t.Fatalf("yaqinda ishlatilgani o‘chirilgan: %d", n)
	}
	view(1)
	if n := starts(runs()); n != 6 {
		t.Fatalf("eng eskisi qolgan: %d", n)
	}
}

// Disk to‘lib bazani to‘xtatib qo‘ymasin: avval eski kesh o‘chadi, baribir sig‘masa birlashtirish boshlanmaydi.
func TestMergeLeavesRoomOnTheDisk(t *testing.T) {
	f := newFixture(t)
	runs := fakeFFmpeg(t, "0")
	size := int64(len(mp4()))
	f.piece(t, f.device.ID, 0, lessonStart, mp4())
	f.piece(t, f.device.ID, 1, lessonStart.Add(time.Minute), mp4())
	view := func(minute int) error {
		from := lessonStart.Add(time.Duration(minute) * time.Minute)
		_, err := f.merge(t.Context(), f.admin(), f.device.ID, from, from.Add(time.Minute))
		return err
	}
	f.svc.diskFree = func(dir string) (int64, error) { return diskReserve + size - int64(len(names(t, dir))), nil }
	if err := view(0); err != nil {
		t.Fatal(err)
	}
	if err := view(1); err != nil || len(names(t, f.svc.MergeDir)) != 1 {
		t.Fatalf("eski kesh joy bo‘shatmadi: %v %v", err, names(t, f.svc.MergeDir))
	}
	f.svc.diskFree = func(string) (int64, error) { return diskReserve + size - 1, nil }
	if err := view(0); err == nil || starts(runs()) != 2 {
		t.Fatalf("joy yo‘q, lekin birlashtirildi: %v %d", err, starts(runs()))
	}
}

func TestJoinedVideoExpiresAnHourAfterLastUse(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v.mp4")
	if err := os.WriteFile(path, []byte("video"), 0o600); err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		var c joinCache
		c.add("k", path, "mp4")
		time.Sleep(59 * time.Minute)
		_, file := c.open("k")
		if file == nil {
			t.Fatal("muddatidan oldin o‘chdi")
		}
		defer file.Close()
		time.Sleep(59 * time.Minute)
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("ishlatilgandan keyin muddat yangilanmadi: %v", err)
		}
		time.Sleep(2 * time.Minute)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("o‘chmadi: %v", err)
		}
		// Ochiq oqim oxirigacha o‘qiladi.
		if body, err := io.ReadAll(file); err != nil || string(body) != "video" {
			t.Fatalf("ochiq fayl: %q %v", body, err)
		}
	})
}

// Egasi qarori (2026-12-25): har dars alohida video, imtihon alohida video, vaqti ustma-ust tushsa ham.
func TestLessonsAndExamNeverShareAVideo(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	f := newFixture(t)
	fakeFFmpeg(t, "0")
	for seq, text := range []string{"dars1", "imtihon1", "dars2", "imtihon2"} {
		f.piece(t, f.device.ID, int64(seq), lessonStart.Add(time.Duration(10+seq)*time.Minute), append(mp4(), text...))
	}
	f.exec(t, `UPDATE lesson_recordings SET lesson_id = $1 WHERE seq IN (0, 2)`, f.lesson)
	client, video := f.server(t, time.Minute)
	stamp := lessonStart.Format("2006-01-02_15-04")
	for _, c := range []struct {
		query, want, name string
		status            int
	}{
		{"", string(mp4()) + "imtihon1" + string(mp4()) + "imtihon2", "_" + stamp + "_imtihon.mp4", 200},
		{"&lessonId=" + f.lesson, string(mp4()) + "dars1" + string(mp4()) + "dars2", "_" + stamp + "_dars.mp4", 200},
		{"&lessonId=" + f.device.ID, "", "", 404},
		{"&lessonId=x", "", "", 400},
		{"&lessonId=" + f.lesson + "&lessonId=" + f.lesson, "", "", 400},
	} {
		res, body := fetch(t, client, "GET", video+c.query, "")
		if res.StatusCode != c.status || c.status == 200 && (body != c.want || !strings.HasSuffix(res.Header.Get("Content-Disposition"), c.name)) {
			t.Errorf("%q: %d %q %q", c.query, res.StatusCode, res.Header.Get("Content-Disposition"), body)
		}
	}
}
