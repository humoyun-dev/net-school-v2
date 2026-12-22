package main

import (
	"context"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/livekit"
	lk "github.com/livekit/server-sdk-go/v2"
)

// Signalizatsiya yo'lidagi TCP to'siq. Ulanishlarni uzib, qisqa muddat rad etadi: SDK davom ettira olmaydi va to'liq qayta
// ulanadi (`OnReconnecting`). Media (UDP) bu yerdan o'tmaydi.
type breaker struct {
	listener net.Listener
	mu       sync.Mutex
	down     bool
	conns    []net.Conn
}

func newBreaker(t *testing.T, target string) *breaker {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	b := &breaker{listener: listener}
	t.Cleanup(func() {
		listener.Close()
		b.cut(0)
	})
	go func() {
		for {
			client, err := listener.Accept()
			if err != nil {
				return
			}
			server, err := net.Dial("tcp", target)
			b.mu.Lock()
			if err != nil || b.down {
				b.mu.Unlock()
				client.Close()
				if err == nil {
					server.Close()
				}
				continue
			}
			b.conns = append(b.conns, client, server)
			b.mu.Unlock()
			go func() { io.Copy(server, client); server.Close() }()
			go func() { io.Copy(client, server); client.Close() }()
		}
	}()
	return b
}

func (b *breaker) cut(d time.Duration) {
	b.mu.Lock()
	b.down = true
	for _, c := range b.conns {
		c.Close()
	}
	b.conns = nil
	b.mu.Unlock()
	time.Sleep(d)
	b.mu.Lock()
	b.down = false
	b.mu.Unlock()
}

// Nashriyotchiga test tugaguncha 15 kadr/s beradi. Kanal yopilsa (jarayon chiqdi) `gone` yopiladi; `keyframes` — tayanch
// kadr so'rovlari kelgan vaqtlar.
func feed(t *testing.T, publisher *sidecar) (gone chan struct{}, keyframes chan time.Time) {
	t.Helper()
	ack, err := readBlock(publisher.out, 16)
	if err != nil || string(ack) != "published" {
		t.Fatal("nashr tasdig‘i kelmadi")
	}
	gone, keyframes = make(chan struct{}), make(chan time.Time, 256)
	go func() {
		defer close(gone)
		for {
			block, err := readBlock(publisher.out, 16)
			if err != nil {
				return
			}
			if string(block) == "keyframe" {
				select {
				case keyframes <- time.Now():
				default:
				}
			}
		}
	}()
	// Har AU to'liq tayanch kadr (SPS, PPS, IDR): SFU va oluvchi istalgan joydan davom eta oladi.
	au := append([]byte{0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0x8c, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, 0, 0, 0, 1, 0x65},
		[]byte(strings.Repeat("\x88", 400))...)
	go func() {
		ticker := time.NewTicker(time.Second / 15)
		defer ticker.Stop()
		for {
			select {
			case <-gone:
				return
			case <-ticker.C:
				if writeBlock(publisher.in, au) != nil {
					return
				}
			}
		}
	}()
	return gone, keyframes
}

// Qayta ulanishdan keyin ham PLI ota jarayonga yetishi shart: haqiqiy enkoder P-kadr yuboradi, IDR'siz tasvir ochilmaydi.
func expectKeyframeRequest(t *testing.T, keyframes <-chan time.Time, after time.Time) {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case at := <-keyframes:
			if at.After(after) {
				return
			}
		case <-deadline:
			t.Fatal("qayta ulanishdan keyin tayanch kadr so‘rovi kelmadi")
		}
	}
}

func watchFrames(viewer *sidecar) <-chan time.Time {
	frames := make(chan time.Time, 4096)
	go func() {
		defer close(frames)
		for {
			if _, err := readBlock(viewer.out, maxAU); err != nil {
				return
			}
			select {
			case frames <- time.Now():
			default:
			}
		}
	}()
	return frames
}

// `after` dan keyin kamida 15 kadr (1 s) kelishi shart.
func expectFrames(t *testing.T, frames <-chan time.Time, after time.Time, within time.Duration) {
	t.Helper()
	deadline := time.After(within)
	for count := 0; count < 15; {
		select {
		case at, ok := <-frames:
			if !ok {
				t.Fatal("tomoshabin jarayoni chiqib ketdi")
			}
			if at.After(after) {
				count++
			}
		case <-deadline:
			t.Fatal("kadr qaytmadi")
		}
	}
}

func expectExit(t *testing.T, gone <-chan struct{}, name string) {
	t.Helper()
	select {
	case <-gone:
	case <-time.After(10 * time.Second):
		t.Fatal(name + " haqiqiy uzilishda chiqmadi")
	}
}

func alive(t *testing.T, gone <-chan struct{}) {
	t.Helper()
	select {
	case <-gone:
		t.Fatal("nashriyotchi jarayoni chiqib ketdi")
	default:
	}
}

func participantSID(t *testing.T, ctx context.Context, admin *lk.RoomServiceClient, room, identity string) string {
	t.Helper()
	list, err := admin.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: room})
	if err != nil {
		t.Fatal("ishtirokchilar o‘qilmadi")
	}
	for _, p := range list.Participants {
		if p.Identity == identity {
			return p.Sid
		}
	}
	return ""
}

func TestReconnectLiveKit(t *testing.T) {
	dir := os.Getenv("B02_TEST_DIR")
	if dir == "" {
		t.Skip("alohida LiveKit va sinov CA talab qilinadi")
	}
	gateway, admin, key := syntheticHub(t, dir, nil)
	ca := filepath.Join(dir, "ca.pem")
	for _, name := range []string{"nashriyotchi-qayta-ulanadi", "tomoshabin-qayta-ulanadi", "nashriyotchi-almashadi", "xona-ochirildi"} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
			defer cancel()
			room := uuid.NewString()
			if _, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: room}); err != nil {
				t.Fatal("sinov xonasi yaratilmadi")
			}
			defer admin.DeleteRoom(context.WithoutCancel(ctx), &livekit.DeleteRoomRequest{Room: room})
			line := newBreaker(t, strings.TrimPrefix(gateway.URL, "https://"))
			side := func(role, origin string) hello {
				return hello{Origin: origin, URL: "wss" + strings.TrimPrefix(origin, "https"), Role: role, Room: room, FPS: 15, Token: testToken(t, key, role, room)}
			}
			publish, watch := side("publish", gateway.URL), side("watch", gateway.URL)
			switch name {
			case "nashriyotchi-qayta-ulanadi":
				publish = side("publish", "https://"+line.listener.Addr().String())
				publish.KeyframeFeedback = true
			case "tomoshabin-qayta-ulanadi":
				watch = side("watch", "https://"+line.listener.Addr().String())
				publish.KeyframeFeedback = true
			}
			bin := os.Getenv("B02_TEST_BIN")
			viewer := startChild(t, ctx, bin, ca, watch)
			publisher := startChild(t, ctx, bin, ca, publish)
			gone, keyframes := feed(t, publisher)
			frames := watchFrames(viewer)
			expectFrames(t, frames, time.Time{}, 15*time.Second)

			switch name {
			case "nashriyotchi-qayta-ulanadi", "tomoshabin-qayta-ulanadi":
				identity := "publish"
				if name == "tomoshabin-qayta-ulanadi" {
					identity = "watch"
				}
				before := participantSID(t, ctx, admin, room, identity)
				line.cut(2 * time.Second)
				restored := time.Now()
				// Qayta ulanish boshlanib ulgursin: undan oldin media hali eski ulanishdan kelishi mumkin.
				expectFrames(t, frames, time.Now().Add(5*time.Second), 18*time.Second)
				alive(t, gone)
				expectKeyframeRequest(t, keyframes, restored)
				if after := participantSID(t, ctx, admin, room, identity); after == "" || after == before {
					t.Fatal("to‘liq qayta ulanish bo‘lmadi, sinov hech narsani tekshirmadi", before, after)
				}
			case "nashriyotchi-almashadi":
				second := startChild(t, ctx, bin, ca, publish)
				replaced, _ := feed(t, second)
				expectExit(t, gone, "eski nashriyotchi")
				expectFrames(t, frames, time.Now(), 15*time.Second)
				alive(t, replaced)
			case "xona-ochirildi":
				if _, err := admin.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: room}); err != nil {
					t.Fatal("xona o‘chirilmadi")
				}
				expectExit(t, gone, "nashriyotchi")
				deadline := time.After(10 * time.Second)
				for open := true; open; {
					select {
					case _, open = <-frames:
					case <-deadline:
						t.Fatal("tomoshabin haqiqiy uzilishda chiqmadi")
					}
				}
				if err := viewer.cmd.Wait(); err != nil {
					t.Fatal("tomoshabin toza chiqmadi", err)
				}
				if err := publisher.cmd.Wait(); err != nil {
					t.Fatal("nashriyotchi toza chiqmadi", err)
				}
			}
		})
	}
}
