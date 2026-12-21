package thumbnails

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

const origin = "https://hub.test"

type fixture struct {
	*testdb.Classroom
	hub    *Hub
	server *httptest.Server
	lesson string
	device string
	key    ed25519.PrivateKey
}

func setup(t *testing.T) *fixture {
	t.Helper()
	c := testdb.NewClassroom(t)
	f := &fixture{Classroom: c}
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	f.key = key
	der, _ := x509.MarshalPKIXPublicKey(pub)
	sum := sha256.Sum256(der)
	if err := c.DB.QueryRow(`INSERT INTO devices (organization_id, site_id, room_id, hostname, public_key, key_fingerprint)
		VALUES ($1, $2, $3, 'pc', $4, $5) RETURNING id`, c.Org, c.Site, c.Room, der, hex.EncodeToString(sum[:])).Scan(&f.device); err != nil {
		t.Fatal(err)
	}
	f.lesson = c.Lesson(t, c.Room, c.Teacher, time.Now().UTC().Truncate(time.Millisecond))
	for _, user := range []struct{ name, id string }{{"teacher", c.Teacher}, {"other", c.OtherRoomTeacher}, {"admin", c.Admin}} {
		if _, err := c.DB.Exec(`INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at)
			VALUES ($1, sha256(convert_to($2, 'UTF8')), now(), now() + interval '1 hour')`, user.id, user.name+"-token"); err != nil {
			t.Fatal(err)
		}
	}
	f.hub = New(Deps{DB: c.DB, PublicOrigin: origin})
	t.Cleanup(f.hub.Close)
	f.server = httptest.NewServer(httpx.Mux(c.DB, origin, Routes(Deps{DB: c.DB, PublicOrigin: origin, Hub: f.hub}), nil))
	t.Cleanup(f.server.Close)
	return f
}

var stamp = time.Now().UnixMilli()

// sign Companion imzosi (ADR 0005): NSDEV1, usul, URI, vaqt va tana SHA-256.
func (f *fixture) sign(req *http.Request, body []byte) {
	stamp++
	ts := strconv.FormatInt(stamp, 10)
	digest := sha256.Sum256(body)
	input := fmt.Sprintf("NSDEV1\n%s\n%s\n%s\n%x", req.Method, req.URL.RequestURI(), ts, digest)
	req.Header.Set("X-Ns-Device-Id", f.device)
	req.Header.Set("X-Ns-Timestamp", ts)
	req.Header.Set("X-Ns-Signature", base64.RawURLEncoding.EncodeToString(ed25519.Sign(f.key, []byte(input))))
}

func (f *fixture) post(t *testing.T, body []byte, contentType string) int {
	t.Helper()
	req, _ := http.NewRequest("POST", f.server.URL+"/api/v1/device/thumbnails", bytes.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	f.sign(req, body)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

func count(t *testing.T, db *sql.DB, table string) (n int) {
	t.Helper()
	if err := db.QueryRow(`SELECT count(*) FROM ` + table).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// POST tartibi Nest’dagidek va kadr DB’ga, outbox’ga, auditga tushmaydi.
func TestPostFrame(t *testing.T) {
	f := setup(t)
	before := [3]int{count(t, f.DB, "outbox"), count(t, f.DB, "audit_events"), count(t, f.DB, "events")}
	if got := f.post(t, jpeg(1, 16), "image/jpeg"); got != 204 {
		t.Fatalf("birinchi kadr: %d", got)
	}
	if got := f.post(t, jpeg(2, 16), "image/jpeg"); got != 429 {
		t.Fatalf("tez kadr: %d", got)
	}
	if got := f.post(t, []byte("not a jpeg at all"), "image/jpeg"); got != 400 {
		t.Fatalf("JPEG emas: %d", got)
	}
	if got := f.post(t, jpeg(3, 16), "application/octet-stream"); got != 401 {
		t.Fatalf("boshqa Content-Type: %d", got)
	}
	if got := f.post(t, jpeg(3, MaxBytes+1), "image/jpeg"); got != 413 {
		t.Fatalf("limitdan katta: %d", got)
	}
	if got := f.post(t, jpeg(4, MaxBytes), "image/jpeg"); got != 429 && got != 204 {
		t.Fatalf("limitdagi kadr: %d", got)
	}
	if frame, ok := f.hub.Store.Latest(f.device, f.lesson, false); !ok || frame.Seq != 1 || frame.JPEG[3] != 1 {
		t.Fatalf("saqlangan kadr: %v %v", frame, ok)
	}
	if after := [3]int{count(t, f.DB, "outbox"), count(t, f.DB, "audit_events"), count(t, f.DB, "events")}; after != before {
		t.Fatalf("kadr jadvallarga tushdi: %v -> %v", before, after)
	}
	// Dars tugagach va kuzatuv bo‘lmasa 409; kuzatuv bilan dars tashqarisida qabul qilinadi.
	f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = now(), end_reason = 'teacher' WHERE id = $1`, f.lesson)
	time.Sleep(450 * time.Millisecond)
	if got := f.post(t, jpeg(5, 16), "image/jpeg"); got != 409 {
		t.Fatalf("darssiz va kuzatuvsiz: %d", got)
	}
	release := f.hub.Watch.Watch([]string{f.device})
	defer release()
	if got := f.post(t, jpeg(6, 16), "image/jpeg"); got != 204 {
		t.Fatalf("kuzatuv ostida: %d", got)
	}
}

func (f *fixture) dial(path string, header http.Header) (*websocket.Conn, *http.Response, error) {
	url := "ws" + strings.TrimPrefix(f.server.URL, "http") + path
	return websocket.DefaultDialer.Dial(url, header)
}

func (f *fixture) viewerHeader(user, from string) http.Header {
	h := http.Header{"Cookie": {"__Host-ns_sid=" + user + "-token"}}
	if from != "" {
		h.Set("Origin", from)
	}
	return h
}

func (f *fixture) ingest(t *testing.T) *websocket.Conn {
	t.Helper()
	req, _ := http.NewRequest("GET", f.server.URL+"/api/v1/device/thumbnails", nil)
	f.sign(req, nil)
	ws, res, err := f.dial("/api/v1/device/thumbnails", http.Header{"X-Ns-Device-Id": req.Header["X-Ns-Device-Id"],
		"X-Ns-Timestamp": req.Header["X-Ns-Timestamp"], "X-Ns-Signature": req.Header["X-Ns-Signature"]})
	if err != nil {
		t.Fatalf("ingest ulanmadi: %v %v", err, res)
	}
	t.Cleanup(func() { ws.Close() })
	return ws
}

func refusal(t *testing.T, f *fixture, path string, header http.Header, want int) {
	t.Helper()
	ws, res, err := f.dial(path, header)
	if err == nil {
		ws.Close()
		t.Fatalf("%s: ulandi, %d kutilgan edi", path, want)
	}
	if res == nil || res.StatusCode != want {
		t.Fatalf("%s: %v %v, %d kutilgan edi", path, res, err, want)
	}
}

func TestStreamRefusalsInNestOrder(t *testing.T) {
	f := setup(t)
	lesson := "/api/v1/lessons/" + f.lesson + "/thumbnails/stream"
	room := "/api/v1/rooms/" + f.Room + "/thumbnails/stream"
	refusal(t, f, lesson, f.viewerHeader("teacher", ""), 403)          // Origin yo‘q
	refusal(t, f, lesson, f.viewerHeader("teacher", "https://x"), 403) // begona Origin
	refusal(t, f, lesson, f.viewerHeader("nobody", origin), 401)
	refusal(t, f, lesson, f.viewerHeader("other", origin), 403) // boshqa xona o‘qituvchisi
	refusal(t, f, "/api/v1/lessons/not-a-uuid/thumbnails/stream", f.viewerHeader("teacher", origin), 403)
	refusal(t, f, room, f.viewerHeader("teacher", origin), 403) // xona oqimi amalda faqat admin
	var denied int
	f.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE action = 'remote.view' AND result = 'denied'`).Scan(&denied)
	if denied != 3 {
		t.Fatalf("rad etish auditi: %d", denied)
	}
	f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = now(), end_reason = 'teacher' WHERE id = $1`, f.lesson)
	refusal(t, f, lesson, f.viewerHeader("teacher", origin), 409)
	// Oddiy GET (upgrade’siz) Nest’da Express 404.
	res, err := http.Get(f.server.URL + lesson)
	if err != nil || res.StatusCode != 404 {
		t.Fatalf("upgrade’siz GET: %v %v", res, err)
	}
	res.Body.Close()
}

// messages gorilla’da o‘qish muddati xatosi doimiy: shuning uchun bitta goroutine o‘qiydi, sinov kanaldan kutadi.
func messages(ws *websocket.Conn) <-chan []byte {
	out := make(chan []byte, 16)
	go func() {
		defer close(out)
		for {
			if _, data, err := ws.ReadMessage(); err != nil {
				return
			} else {
				out <- data
			}
		}
	}()
	return out
}

func read(in <-chan []byte, within time.Duration) ([]byte, bool) {
	select {
	case data, ok := <-in:
		return data, ok
	case <-time.After(within):
		return nil, false
	}
}

// Qurilmadan kelgan kadr o‘qituvchi oqimiga 16 bayt UUID bilan boradi; interval ichidagi kadr interval tugaganda yuboriladi.
func TestIngestToLessonStream(t *testing.T) {
	f := setup(t)
	before := [3]int{count(t, f.DB, "outbox"), count(t, f.DB, "audit_events"), count(t, f.DB, "events")}
	viewer, _, err := f.dial("/api/v1/lessons/"+f.lesson+"/thumbnails/stream", f.viewerHeader("teacher", origin))
	if err != nil {
		t.Fatal(err)
	}
	defer viewer.Close()
	in := messages(viewer)
	ingest := f.ingest(t)
	id, _ := hex.DecodeString(strings.ReplaceAll(f.device, "-", ""))

	if err := ingest.WriteMessage(websocket.BinaryMessage, jpeg(1, 32)); err != nil {
		t.Fatal(err)
	}
	got, ok := read(in, 3*time.Second)
	if !ok || !bytes.Equal(got[:16], id) || !bytes.Equal(got[16:], jpeg(1, 32)) {
		t.Fatalf("birinchi kadr: %v %x", ok, got)
	}
	// 400 ms dan keyin yetib kelgan kadr saqlanadi, lekin oqim intervali (1 s) tugaguncha yuborilmaydi.
	time.Sleep(450 * time.Millisecond)
	ingest.WriteMessage(websocket.BinaryMessage, jpeg(2, 32))
	if got, ok := read(in, 300*time.Millisecond); ok {
		t.Fatalf("interval ichida yuborildi: %x", got)
	}
	got, ok = read(in, 2*time.Second)
	if !ok || !bytes.Equal(got[16:], jpeg(2, 32)) {
		t.Fatalf("interval tugagach oxirgi kadr: %v %x", ok, got)
	}
	// Matn xabari 1003 bilan yopiladi (faqat binary).
	ingest.WriteMessage(websocket.TextMessage, []byte("hi"))
	ingest.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := ingest.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseUnsupportedData) {
		t.Fatalf("matn xabari: %v", err)
	}
	if after := [3]int{count(t, f.DB, "outbox"), count(t, f.DB, "audit_events"), count(t, f.DB, "events")}; after != before {
		t.Fatalf("kadr jadvallarga tushdi: %v -> %v", before, after)
	}
}

func TestIngestRefusalsAndReplacement(t *testing.T) {
	f := setup(t)
	var skew atomic.Int64 // a’zolik tekshiruvi 5 s dan keyin: soatni suramiz
	f.hub.now = func() time.Time { return time.Now().Add(time.Duration(skew.Load())) }
	header := http.Header{"X-Ns-Device-Id": {f.device}, "X-Ns-Timestamp": {strconv.FormatInt(time.Now().UnixMilli(), 10)}, "X-Ns-Signature": {"x"}}
	refusal(t, f, "/api/v1/device/thumbnails", header, 401)
	first := f.ingest(t)
	second := f.ingest(t)
	// 4000 yopish kadri kelgach (ya'ni second ro'yxatga olingan) eski soketdan yozilgan kadr saqlanmaydi.
	first.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := first.ReadMessage(); !websocket.IsCloseError(err, 4000) {
		t.Fatalf("eski soket: %v", err)
	}
	first.WriteMessage(websocket.BinaryMessage, jpeg(9, 16))
	time.Sleep(300 * time.Millisecond)
	if _, ok := f.hub.Store.Latest(f.device, f.lesson, true); ok {
		t.Fatal("almashtirilgan soketdagi kadr saqlandi")
	}
	// Dars tugagach yangi ulanish 409; ochiq soket keyingi tekshiruvda 4409 bilan yopiladi.
	f.DB.Exec(`UPDATE lessons SET status = 'ended', ended_at = now(), end_reason = 'teacher' WHERE id = $1`, f.lesson)
	req, _ := http.NewRequest("GET", f.server.URL+"/api/v1/device/thumbnails", nil)
	f.sign(req, nil)
	refusal(t, f, "/api/v1/device/thumbnails", http.Header{"X-Ns-Device-Id": req.Header["X-Ns-Device-Id"],
		"X-Ns-Timestamp": req.Header["X-Ns-Timestamp"], "X-Ns-Signature": req.Header["X-Ns-Signature"]}, 409)
	skew.Store(int64(6 * time.Second))
	second.WriteMessage(websocket.BinaryMessage, jpeg(1, 16))
	second.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := second.ReadMessage(); !websocket.IsCloseError(err, 4409) {
		t.Fatalf("doira o‘zgargan soket: %v", err)
	}
	if _, ok := f.hub.Store.Latest(f.device, f.lesson, true); ok {
		t.Fatal("eski doirada kadr saqlandi")
	}
}

// Xona oqimi qurilmalarni «kuzatilmoqda» qiladi va yopilganda bo‘shatadi; sessiya qayta tekshiruvi ruxsatsizni 4401 bilan uzadi.
func TestRoomStreamWatchesAndRechecks(t *testing.T) {
	f := setup(t)
	viewer, _, err := f.dial("/api/v1/rooms/"+f.Room+"/thumbnails/stream", f.viewerHeader("admin", origin))
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for !f.hub.Watch.IsWatched(f.device) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !f.hub.Watch.IsWatched(f.device) {
		t.Fatal("xona oqimi qurilmani kuzatuvga olmadi")
	}
	// Sessiya o‘chirildi: qayta tekshiruv 4401 bilan yopadi va kuzatuv darhol bo‘shaydi.
	f.DB.Exec(`DELETE FROM auth_sessions WHERE token_hash = sha256(convert_to('admin-token', 'UTF8'))`)
	f.hub.recheck(t.Context())
	viewer.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := viewer.ReadMessage(); !websocket.IsCloseError(err, 4401) {
		t.Fatalf("qayta tekshiruv: %v", err)
	}
	if f.hub.Watch.IsWatched(f.device) {
		t.Fatal("yopilgan oqim kuzatuvni bo‘shatmadi")
	}
	viewer.Close()
}

func TestLatestFrameRoute(t *testing.T) {
	f := setup(t)
	path := "/api/v1/lessons/" + f.lesson + "/devices/" + f.device + "/thumbnail"
	get := func(user, path string) *http.Response {
		req, _ := http.NewRequest("GET", f.server.URL+path, nil)
		req.Header.Set("Cookie", "__Host-ns_sid="+user+"-token")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res
	}
	if res := get("teacher", path); res.StatusCode != 404 {
		t.Fatalf("kadrsiz: %d", res.StatusCode)
	}
	f.hub.Store.Put(f.device, f.lesson, jpeg(7, 20))
	res := get("teacher", path)
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "image/jpeg" || res.Header.Get("Cache-Control") != "no-store" ||
		res.Header.Get("X-Ns-Frame-Seq") != "1" || res.ContentLength != 20 || res.Header.Get("Etag") != "" ||
		!strings.HasSuffix(res.Header.Get("X-Ns-Frame-At"), "Z") {
		t.Fatalf("javob: %d %v", res.StatusCode, res.Header)
	}
	for _, tc := range [][2]string{{"other", path}, {"teacher", "/api/v1/lessons/" + f.lesson + "/devices/" + f.OtherRoom + "/thumbnail"},
		{"teacher", "/api/v1/lessons/x/devices/" + f.device + "/thumbnail"}} {
		if res := get(tc[0], tc[1]); res.StatusCode != 403 {
			t.Fatalf("%v: %d", tc, res.StatusCode)
		}
	}
	var denied int
	f.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE action = 'remote.view' AND result = 'denied'`).Scan(&denied)
	if denied != 3 {
		t.Fatalf("rad etish auditi: %d", denied)
	}
}

// Qayta tekshiruv oqim yopilish kodlari: sessiya yo‘q — 4401 (ruxsat avval), dars tugagan — 4410.
func TestLessonStreamRecheckCloseCodes(t *testing.T) {
	for _, tc := range []struct {
		name    string
		breakIt string
		code    int
	}{
		{"sessiya o‘chirildi", `DELETE FROM auth_sessions WHERE token_hash = sha256(convert_to('teacher-token', 'UTF8'))`, 4401},
		{"dars tugadi", `UPDATE lessons SET status = 'ended', ended_at = now(), end_reason = 'teacher' WHERE status = 'active'`, 4410},
		{"o‘qituvchi xonadan olindi", `DELETE FROM room_memberships`, 4401},
	} {
		f := setup(t)
		viewer, _, err := f.dial("/api/v1/lessons/"+f.lesson+"/thumbnails/stream", f.viewerHeader("teacher", origin))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.DB.Exec(tc.breakIt); err != nil {
			t.Fatal(err)
		}
		f.hub.recheck(t.Context())
		viewer.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, _, err := viewer.ReadMessage(); !websocket.IsCloseError(err, tc.code) {
			t.Errorf("%s: %v, %d kutilgan edi", tc.name, err, tc.code)
		}
		viewer.Close()
	}
}
