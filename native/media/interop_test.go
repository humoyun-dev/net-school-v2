package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	lk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// Tashqi LiveKit sinovida (classroom) o'sha serverning kalit nomi.
var tokenKey = "b02test"

func testToken(t *testing.T, secret, role, room string) string {
	return participantToken(t, secret, role, role, room)
}

func participantToken(t *testing.T, secret, role, identity, room string) string {
	t.Helper()
	v := auth.VideoGrant{Room: room, RoomJoin: true}
	v.SetCanPublish(role == "publish")
	v.SetCanSubscribe(role == "watch")
	v.SetCanPublishData(false)
	if role == "publish" {
		v.SetCanPublishSources([]livekit.TrackSource{livekit.TrackSource_SCREEN_SHARE})
	}
	token, err := auth.NewAccessToken(tokenKey, secret).SetIdentity(identity).SetValidFor(time.Minute).SetVideoGrant(&v).ToJWT()
	if err != nil {
		t.Fatal("sinov tokeni yaratilmadi")
	}
	return token
}

type sidecar struct {
	cmd *exec.Cmd
	in  io.WriteCloser
	out io.ReadCloser
}

func startChild(t *testing.T, ctx context.Context, bin, cert string, h hello) *sidecar {
	t.Helper()
	if !h.valid(time.Now()) {
		t.Fatal("sinov ruxsati va konfiguratsiya mos emas")
	}
	cmd := exec.CommandContext(ctx, bin)
	cmd.Env = []string{"SSL_CERT_FILE=" + cert}
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		in.Close()
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	})
	data, err := json.Marshal(h)
	if err != nil {
		t.Fatal(err)
	}
	if err = writeBlock(in, data); err != nil {
		t.Fatal(err)
	}
	return &sidecar{cmd, in, out}
}

// RTP orqali AUD va Annex B prefiks uzunligi o‘zgarishi mumkin. Barcha VCL baytlarini solishtiramiz.
func picture(data []byte) [32]byte {
	hash := sha256.New()
	data = bytes.ReplaceAll(data, []byte{0, 0, 0, 1}, []byte{0, 0, 1})
	for nal := range bytes.SplitSeq(data, []byte{0, 0, 1}) {
		if len(nal) > 0 && (nal[0]&31 == 1 || nal[0]&31 == 5) {
			hash.Write(nal)
		}
	}
	var result [32]byte
	copy(result[:], hash.Sum(nil))
	return result
}

func syntheticHub(t *testing.T, dir string, echoBearer func() bool) (*httptest.Server, *lk.RoomServiceClient, string) {
	t.Helper()
	secret, err := os.ReadFile(filepath.Join(dir, "b02-secret"))
	if err != nil {
		t.Fatal(err)
	}
	key := strings.TrimSpace(string(secret))
	backend, _ := url.Parse("http://b02-sfu:7880")
	proxy := httputil.NewSingleHostReverseProxy(backend)
	proxy.ErrorLog = log.New(io.Discard, "", 0)
	gateway := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/rtc" || r.Header.Get("Upgrade") != "websocket" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			http.NotFound(w, r)
			return
		}
		if echoBearer != nil && echoBearer() {
			// SDK xatoga upstream tanasini qo‘shsa ham bola jarayon uni logga chiqarmasligi kerak.
			http.Error(w, r.Header.Get("Authorization"), http.StatusForbidden)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "peer.pem"), filepath.Join(dir, "peer.key"))
	if err != nil {
		t.Fatal(err)
	}
	gateway.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	gateway.Config.ErrorLog = log.New(io.Discard, "", 0)
	gateway.StartTLS()
	t.Cleanup(gateway.Close)
	admin := lk.NewRoomServiceClient(backend.String(), "b02test", key)
	return gateway, admin, key
}

// SFU e’lon qilgan profilni ham tekshiramiz. Dekodlangan kadr o‘lchami buning o‘rnini bosa olmaydi.
func checkScreenRoster(t *testing.T, ctx context.Context, admin *lk.RoomServiceClient, room string, watchIDs []string, width, height int) {
	t.Helper()
	list, err := admin.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: room})
	if err != nil || len(list.Participants) != len(watchIDs)+1 {
		t.Fatal("SFU ishtirokchilari soni mos emas")
	}
	watching := make(map[string]bool, len(watchIDs))
	for _, id := range watchIDs {
		watching[id] = true
	}
	teacher := false
	for _, peer := range list.Participants {
		perm := peer.Permission
		if peer.Identity == "teacher" {
			if perm == nil || !perm.CanPublish || perm.CanSubscribe || len(peer.Tracks) != 1 {
				t.Fatal("O‘qituvchining SFU treki yoki ruxsati mos emas")
			}
			track := peer.Tracks[0]
			if track.Type != livekit.TrackType_VIDEO || track.Source != livekit.TrackSource_SCREEN_SHARE ||
				!strings.EqualFold(track.MimeType, "video/H264") || int(track.Width) != width || int(track.Height) != height {
				t.Fatalf("SFU ekran treki %dx%d H.264 bo‘lishi kerak, olingani: %dx%d %s", width, height, track.Width, track.Height, track.MimeType)
			}
			teacher = true
			continue
		}
		if !watching[peer.Identity] || perm == nil || !perm.CanSubscribe || perm.CanPublish || perm.CanPublishData || len(peer.Tracks) != 0 {
			t.Fatal("SFU tomoshabini yoki uning ruxsati mos emas")
		}
		delete(watching, peer.Identity)
	}
	if !teacher || len(watching) != 0 {
		t.Fatal("SFU ro‘yxatida kutilgan ishtirokchi yo‘q")
	}
	t.Logf("SFU: bitta %dx%d H.264 ekran treki, %d ta faqat tomosha qiluvchi", width, height, len(watchIDs))
}

func TestSyntheticLiveKit(t *testing.T) {
	dir := os.Getenv("B02_TEST_DIR")
	if dir == "" {
		t.Skip("alohida LiveKit va sinov CA talab qilinadi")
	}
	var echoFailure, echoSeen atomic.Bool
	gateway, admin, key := syntheticHub(t, dir, func() bool {
		if echoFailure.Load() {
			echoSeen.Store(true)
			return true
		}
		return false
	})
	t.Run("rad-etish", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		room := uuid.NewString()
		if _, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: room}); err != nil {
			t.Fatal("sinov xonasi yaratilmadi")
		}
		defer admin.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: room})
		base := hello{Origin: gateway.URL, URL: "wss" + strings.TrimPrefix(gateway.URL, "https"), Room: room, Role: "watch", FPS: 15, Token: testToken(t, key, "watch", room)}
		for _, name := range []string{"imzo", "xona", "CA", "log", "kadr"} {
			t.Run(name, func(t *testing.T) {
				h := base
				ca := filepath.Join(dir, "ca.pem")
				switch name {
				case "imzo":
					h.Token = testToken(t, uuid.NewString(), "watch", room)
				case "xona":
					h.Room = uuid.NewString()
				case "log":
					echoFailure.Store(true)
					defer echoFailure.Store(false)
				case "CA":
					ca = filepath.Join(dir, "mavjud-emas.pem")
				case "kadr":
					h.Role = "publish"
					h.Token = testToken(t, key, "publish", room)
				}
				checkRejected(t, ctx, h, ca, name == "kadr")
				if name == "log" && !echoSeen.Load() {
					t.Fatal("sinov proksisiga so‘rov kelmadi")
				}
			})
		}
	})
	for _, fps := range []int{15, 30} {
		t.Run(strconv.Itoa(fps), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
			defer cancel()
			room := uuid.NewString()
			_, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: room})
			if err != nil {
				t.Fatal("sinov xonasi yaratilmadi")
			}
			defer admin.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: room})
			watch := hello{Origin: gateway.URL, URL: "wss" + strings.TrimPrefix(gateway.URL, "https"), Role: "watch", Room: room, FPS: fps, Token: testToken(t, key, "watch", room)}
			publish := watch
			publish.Role = "publish"
			publish.Token = testToken(t, key, "publish", room)
			checkStream(t, ctx, filepath.Join(dir, "ca.pem"), watch, publish)
		})
	}
}

// Boshqa kodekdagi ekran treki (masalan, brauzer VP8 si) 20 soniyalik jimlikni kutmasdan, o‘z chiqish kodi bilan tugaydi:
// nashr tomoshabindan oldin ham, keyin ham boshlangan bo‘lsa.
func TestUnsupportedCodec(t *testing.T) {
	dir := os.Getenv("B02_TEST_DIR")
	if dir == "" {
		t.Skip("alohida LiveKit va sinov CA talab qilinadi")
	}
	gateway, admin, key := syntheticHub(t, dir, nil)
	for _, watchFirst := range []bool{false, true} {
		t.Run(fmt.Sprintf("oldin-tomoshabin=%v", watchFirst), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			room := uuid.NewString()
			if _, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: room}); err != nil {
				t.Fatal("sinov xonasi yaratilmadi")
			}
			defer admin.DeleteRoom(context.WithoutCancel(ctx), &livekit.DeleteRoomRequest{Room: room})
			h := hello{Origin: gateway.URL, URL: "wss" + strings.TrimPrefix(gateway.URL, "https"), Room: room, Role: "watch", FPS: 15, Token: testToken(t, key, "watch", room)}
			participants := func(n int, tracks int) {
				t.Helper()
				for ; ctx.Err() == nil; time.Sleep(50 * time.Millisecond) {
					list, err := admin.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: room})
					if err != nil || len(list.Participants) != n {
						continue
					}
					published := 0
					for _, p := range list.Participants {
						published += len(p.Tracks)
					}
					if published == tracks {
						return
					}
				}
				t.Fatal("xona kutilgan holatga kelmadi")
			}
			var viewer *sidecar
			if watchFirst {
				viewer = startChild(t, ctx, os.Getenv("B02_TEST_BIN"), filepath.Join(dir, "ca.pem"), h)
				participants(1, 0)
			}
			publisher, err := lk.ConnectToRoomWithToken("ws://b02-sfu:7880", testToken(t, key, "publish", room), lk.NewRoomCallback(), lk.WithAutoSubscribe(false))
			if err != nil {
				t.Fatal("VP8 nashriyotchisi ulanmadi")
			}
			defer publisher.Disconnect()
			track, err := lk.NewLocalTrack(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000})
			if err != nil {
				t.Fatal(err)
			}
			defer track.Close()
			if _, err = publisher.LocalParticipant.PublishTrack(track, &lk.TrackPublicationOptions{Name: "screen", Source: livekit.TrackSource_SCREEN_SHARE, VideoWidth: 16, VideoHeight: 16}); err != nil {
				t.Fatal("VP8 nashri rad etildi")
			}
			// SFU trekni birinchi RTP paketidan keyin e’lon qiladi. Tasvir dekodlanmaydi, 16×16 VP8 kalit kadr sarlavhasi yetarli.
			go func() {
				for ctx.Err() == nil {
					_ = track.WriteSample(media.Sample{Data: []byte{0x10, 0, 0, 0x9d, 0x01, 0x2a, 16, 0, 16, 0, 0, 0}, Duration: 50 * time.Millisecond}, nil)
					time.Sleep(50 * time.Millisecond)
				}
			}()
			if !watchFirst {
				participants(1, 1)
				viewer = startChild(t, ctx, os.Getenv("B02_TEST_BIN"), filepath.Join(dir, "ca.pem"), h)
			}
			started := time.Now()
			output, err := io.ReadAll(viewer.out)
			var exit *exec.ExitError
			if wait := viewer.cmd.Wait(); err != nil || len(output) != 0 || !errors.As(wait, &exit) || exit.ExitCode() != 3 {
				t.Fatalf("kodek mos emasligi 3-kod bilan tugashi kerak: %v, %d bayt (%v)", wait, len(output), err)
			}
			t.Logf("VP8 namoyishi %s da rad etildi", time.Since(started).Round(time.Millisecond))
		})
	}
}

func checkRejected(t *testing.T, ctx context.Context, h hello, ca string, invalidFrame bool) {
	t.Helper()
	cmd := exec.CommandContext(ctx, os.Getenv("B02_TEST_BIN"))
	cmd.Env = []string{"SSL_CERT_FILE=" + ca, "PION_LOG_TRACE=all"}
	var diagnostic bytes.Buffer
	cmd.Stderr = &diagnostic
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(h)
	if err := writeBlock(in, data); err != nil {
		t.Fatal(err)
	}
	if invalidFrame {
		ack, err := readBlock(out, 16)
		if err != nil || string(ack) != "published" {
			t.Fatal("kadrdan oldingi tasdiq kelmadi")
		}
		if err := writeBlock(in, []byte("H.264 emas")); err != nil {
			t.Fatal(err)
		}
	}
	output, err := io.ReadAll(out)
	if err != nil || cmd.Wait() == nil || ctx.Err() != nil || len(output) != 0 || strings.TrimSpace(diagnostic.String()) != failure {
		t.Fatal("sessiya yopilishi yoki logni yashirish sharti buzildi")
	}
}

func syntheticClip(t *testing.T, ctx context.Context, size string, fps, frames int, encoder ...string) ([][]byte, map[[32]byte]int) {
	t.Helper()
	gen := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-f", "lavfi", "-i", fmt.Sprintf("testsrc2=size=%s:rate=%d", size, fps), "-frames:v", strconv.Itoa(frames), "-c:v", "libx264", "-profile:v", "baseline", "-threads", "1", "-preset", "ultrafast", "-tune", "zerolatency", "-x264-params", fmt.Sprintf("aud=1:repeat-headers=1:keyint=%d:scenecut=0", fps/2))
	gen.Args = append(append(gen.Args, encoder...), "-f", "h264", "pipe:1")
	clip, err := gen.Output()
	if err != nil {
		t.Fatal("FFmpeg sintetik oqim yarata olmadi", err)
	}
	aud := []byte{0, 0, 0, 1, 9}
	parts := bytes.Split(clip, aud)
	if len(parts) != frames+1 || len(parts[0]) != 0 {
		t.Fatal("AUD soni mos emas")
	}
	units := make([][]byte, frames)
	indices := map[[32]byte]int{}
	for i, part := range parts[1:] {
		units[i] = append(bytes.Clone(aud), part...)
		indices[picture(units[i])] = i
	}
	if len(indices) != frames {
		t.Fatal("sinov kadrlari noyob bo‘lishi kerak")
	}
	return units, indices
}

func checkStream(t *testing.T, ctx context.Context, ca string, watch, publish hello) {
	t.Helper()
	fps := publish.FPS
	size := "1280x720"
	if fps == 30 {
		size = "1920x1080"
	}
	frames := 4 * fps
	units, indices := syntheticClip(t, ctx, size, fps, frames)
	bin := os.Getenv("B02_TEST_BIN")
	viewer := startChild(t, ctx, bin, ca, watch)
	started := time.Now()
	publisher := startChild(t, ctx, bin, ca, publish)
	in, published := publisher.in, publisher.out
	ack, err := readBlock(published, 16)
	if err != nil || string(ack) != "published" {
		t.Fatal("nashr tasdig‘i kelmadi")
	}
	type sample struct {
		data []byte
		at   time.Time
	}
	got := make(chan sample, frames)
	go func() {
		defer close(got)
		for {
			b, err := readBlock(viewer.out, maxAU)
			if err != nil {
				return
			}
			got <- sample{b, time.Now()}
		}
	}()
	sent := make([]time.Time, frames)
	ticker := time.NewTicker(time.Second / time.Duration(fps))
	defer ticker.Stop()
	for i, b := range units {
		<-ticker.C
		sent[i] = time.Now()
		if err := writeBlock(in, b); err != nil {
			t.Fatal("uzatish kanali yopildi", err)
		}
	}
	var latencies []time.Duration
	var firstAt, lastAt time.Time
	var received bytes.Buffer
	first, last := -1, -1
	for last != frames-1 {
		select {
		case s, ok := <-got:
			if !ok {
				t.Fatal("qabul kanali yopildi", last)
			}
			i, ok := indices[picture(s.data)]
			if !ok || i <= last {
				t.Fatal("VCL baytlari yoki tartibi buzildi", i, last)
			}
			if first < 0 {
				first = i
				firstAt = s.at
			}
			last = i
			lastAt = s.at
			received.Write(s.data)
			latencies = append(latencies, s.at.Sub(sent[i]))
		case <-ctx.Done():
			t.Fatal("qabul muddati tugadi", last)
		}
	}
	if err := viewer.in.Close(); err != nil {
		t.Fatal("tomoshabin kanali yopilmadi")
	}
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	tail, err := io.ReadAll(published)
	if err != nil || len(tail) != 0 || ctx.Err() != nil {
		t.Fatal("nashr uchun faqat bitta tasdiq kutilgan")
	}
	if err := viewer.cmd.Wait(); err != nil {
		t.Fatal("tomoshabin toza chiqmadi")
	}
	if err := publisher.cmd.Wait(); err != nil {
		t.Fatal("nashriyotchi toza chiqmadi")
	}
	if len(latencies) < fps*2 || lastAt.Sub(firstAt) < 1500*time.Millisecond {
		t.Fatal("yetarli davomiy oqim kelmadi")
	}
	dec := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-xerror", "-f", "h264", "-i", "pipe:0", "-f", "null", "-")
	dec.Stdin = &received
	if err := dec.Run(); err != nil {
		t.Fatal("FFmpeg oqimni dekodlay olmadi")
	}
	slices.Sort(latencies)
	t.Logf("%s/%d: %d/%d AU, birinchi indeks %d, birinchi AU %s, qabul %.1f kadr/s, kanal→kanal p95 %s", size, fps, len(latencies), frames, first, firstAt.Sub(started).Round(time.Millisecond), float64(len(latencies)-1)/lastAt.Sub(firstAt).Seconds(), latencies[(95*len(latencies)+99)/100-1].Round(time.Millisecond))
}

// Nest sinovi ikkala ruxsatni haqiqiy API orqali oladi va faqat stdin orqali beradi.
func TestNestMedia(t *testing.T) {
	if os.Getenv("B02_TEST_NEST") != "1" {
		t.Skip("Nest integratsiya fixture talab qilinadi")
	}
	var input struct{ Watch, Publish hello }
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 2*maxHello+1024)).Decode(&input); err != nil {
		t.Fatal("Nest sinov ruxsatlari o‘qilmadi")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	ca := filepath.Join(os.Getenv("B02_TEST_DIR"), "nest-ca.pem")
	bad := input.Watch
	bad.Token = testToken(t, uuid.NewString(), "watch", bad.Room)
	checkRejected(t, ctx, bad, ca, false)
	// Go brokerining tomosha ruxsati ikkala profilda ham o‘sha-o‘sha. Sifatni o‘qituvchi tanlaydi.
	for _, fps := range []int{15, 30} {
		t.Run(strconv.Itoa(fps), func(t *testing.T) {
			publish := input.Publish
			publish.FPS = fps
			checkStream(t, ctx, ca, input.Watch, publish)
		})
	}
}
