//go:build classroom

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/livekit"
)

// YUV420p tasvirida dastlabki uch kadr turlicha, keyingilari oxirgi tasvirni takrorlaydi.
// Bir oqim yengil, ikkinchisidagi haqiqiy IDR esa 2 MiB chegarasiga yaqin.
func largeAUClip(t *testing.T, ctx context.Context, detailed bool) [][]byte {
	t.Helper()
	const w, h = 1920, 1080
	raw := make([]byte, w*h*3/2)
	var state uint32 = 14403
	start := 0
	for plane, size := range []int{w * h, w * h / 4, w * h / 4} {
		// Qat'iy FFmpeg va QP uchun kalibrlangan shovqin ulushi.
		noisy := int(int64(size) * 1672807 / int64(len(raw)))
		for i := range size {
			state = state*1664525 + 1013904223
			y := byte(128)
			if plane == 0 {
				y = 100
			}
			if detailed && i < noisy {
				y = byte(state >> 24)
			}
			raw[start+i] = y
		}
		start += size
	}
	var in bytes.Buffer
	in.Write(raw)
	for i, y := range []byte{32, 224} {
		x := 250 * (i + 1)
		for row := 648; row < 792; row++ {
			for col := x; col < x+200; col++ {
				raw[row*w+col] = y
			}
		}
		in.Write(raw)
	}
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p",
		"-s", "1920x1080", "-r", "30", "-i", "pipe:0", "-vf", "tpad=stop_mode=clone:stop_duration=9",
		"-frames:v", "270", "-c:v", "libx264", "-threads", "1", "-preset", "ultrafast", "-tune", "zerolatency",
		"-profile:v", "baseline", "-level:v", "4.0", "-qp", "14", "-x264-params",
		"asm=0:aud=1:repeat-headers=1:keyint=360:scenecut=0:slices=1", "-f", "h264", "pipe:1")
	cmd.Stdin = &in
	data, err := cmd.Output()
	if err != nil {
		t.Fatal("FFmpeg sintetik oqimni yaratmadi", err)
	}
	aud := []byte{0, 0, 0, 1, 9}
	parts := bytes.Split(data, aud)
	if len(parts) != 271 || len(parts[0]) != 0 {
		t.Fatal("AUD soni mos emas")
	}
	frames := make([][]byte, 0, 270)
	for i, part := range parts[1:] {
		au := append(bytes.Clone(aud), part...)
		video, key := inspectAU(au)
		if !video || key != (i == 0) || len(au) > maxAU {
			t.Fatalf("Kutilmagan AU: %d", i)
		}
		frames = append(frames, au)
	}
	if detailed {
		// Hajmni to‘ldiruvchi baytlar bilan hosil qilingan IDR qabul qilinmaydi.
		vclBytes := 0
		nals := bytes.ReplaceAll(frames[0], []byte{0, 0, 0, 1}, []byte{0, 0, 1})
		for nal := range bytes.SplitSeq(nals, []byte{0, 0, 1}) {
			if len(nal) > 0 && nal[0]&31 == 5 {
				vclBytes += len(nal)
			}
		}
		if len(frames[0]) < maxAU-1536 || vclBytes < maxAU-2200 {
			t.Fatalf("IDR chegaradan uzoq: AU %d, VCL %d", len(frames[0]), vclBytes)
		}
		checkLateBitstream(t, ctx, lateProfile{w, h, 30}, frames[0])
		t.Logf("Manba IDR: AU %d bayt, VCL %d bayt", len(frames[0]), vclBytes)
	}
	return frames
}

func largeAUPixels(t *testing.T, ctx context.Context, aus [][]byte) [3][32]byte {
	t.Helper()
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-xerror", "-err_detect", "explode", "-threads", "1",
		"-f", "h264", "-i", "pipe:0", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-threads", "1", "-f", "rawvideo", "pipe:1")
	cmd.Stdin = bytes.NewReader(bytes.Join(aus, nil))
	raw, err := cmd.Output()
	const size = 1920 * 1080 * 3 / 2
	if err != nil || len(raw) != 3*size {
		t.Fatalf("Uchta 1080p kadr dekodlanmadi: %d bayt (%v)", len(raw), err)
	}
	var result [3][32]byte
	for i := range result {
		result[i] = sha256.Sum256(raw[i*size : (i+1)*size])
	}
	return result
}

func TestLargeAURecovery(t *testing.T) {
	dir, bin := os.Getenv("B02_TEST_DIR"), os.Getenv("B02_TEST_BIN")
	if os.Getenv("B02_TEST_LARGE_AU") != "1" || dir != "/dev/shm" || bin != "/tmp/b02-media" {
		t.Skip("test-interop.sh --large-au kerak")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	light, large := largeAUClip(t, ctx, false), largeAUClip(t, ctx, true)
	want := largeAUPixels(t, ctx, large[:3])
	if want[0] == want[1] || want[0] == want[2] || want[1] == want[2] {
		t.Fatal("Manba kadrlari farqlanishi kerak")
	}

	var upgrades atomic.Int32
	lateUpgrade := make(chan time.Time, 1)
	gateway, admin, key := syntheticHub(t, dir, func() bool {
		if upgrades.Add(1) == 3 {
			lateUpgrade <- time.Now()
		}
		return false
	})
	room := uuid.NewString()
	if _, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: room}); err != nil {
		t.Fatal("Sinov xonasi yaratilmadi")
	}
	defer admin.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: room})
	spawn := func(role, id string) *sidecar {
		h := hello{Origin: gateway.URL, URL: "wss" + strings.TrimPrefix(gateway.URL, "https"), Room: room, Role: role, FPS: 30,
			Token: participantToken(t, key, role, id, room), KeyframeFeedback: keyframeOption(role == "publish")}
		return startChild(t, ctx, bin, filepath.Join(dir, "ca.pem"), h)
	}
	warm := spawn("watch", "warm")
	pub := spawn("publish", "teacher")
	if ack, err := readBlock(pub.out, 16); err != nil || string(ack) != "published" {
		t.Fatal("Nashr tasdig‘i kelmadi")
	}
	events := make(chan lateBlock, 32)
	go readLateBlocks(ctx, pub.out, -1, 270, 16, events)
	go readLateBlocks(ctx, warm.out, 0, 270, maxAU, events)

	stream := light
	var late *sidecar
	var joined, held, answered, firstSent time.Time
	var noProgress <-chan time.Time
	var got [][]byte
	warmP, replies, index := 0, 0, 0
	lastKey := time.Now()
	ticks := time.NewTicker(time.Second / 30)
	defer ticks.Stop()
	for len(got) < 3 {
		select {
		case <-ctx.Done():
			t.Fatal("Sinov muddati tugadi")
		case <-noProgress:
			t.Fatalf("Kech tomoshabin javob bermadi: javob %d, AU %d/3", replies, len(got))
		case joined = <-lateUpgrade:
		case <-ticks.C:
			if !joined.IsZero() && noProgress == nil {
				// Navbatdagi bloklarning o‘z qabul soati tekshiriladi. Bu taymer jim qolgan kanal uchun.
				noProgress = time.After(time.Until(joined.Add(joinBudget + 5*time.Second)))
			}
			if index >= len(stream) {
				continue
			}
			if index == 0 {
				lastKey = time.Now()
				if replies > 0 && firstSent.IsZero() {
					firstSent = lastKey
				}
			}
			if err := writeBlock(pub.in, stream[index]); err != nil {
				t.Fatal("Nashr kanali yopildi", err)
			}
			index++
			if late == nil && warmP >= 8 && time.Since(lastKey) >= 1500*time.Millisecond {
				late = spawn("watch", "late")
				go readLateBlocks(ctx, late.out, 1, 3, maxAU, events)
			}
		case b := <-events:
			if b.err != nil {
				t.Fatalf("Kutilmaganda kanal yopildi: %d", b.from)
			}
			switch b.from {
			case -1:
				if string(b.data) != "keyframe" {
					t.Fatal("Kutilmagan publisher javobi")
				}
				if late == nil {
					if warmP == 0 && time.Since(lastKey) >= time.Second {
						index = 0
					}
					continue
				}
				if joined.IsZero() {
					select {
					case joined = <-lateUpgrade:
					default:
						continue
					}
				}
				if b.at.Before(joined) {
					continue
				}
				if held.IsZero() {
					// Birinchi so‘rovni ushlab, P kadrlarni uzatishda davom etamiz.
					held = b.at
					continue
				}
				if b.at.Sub(held) < 900*time.Millisecond || b.at.Sub(answered) < time.Second || replies == 2 || len(got) > 0 {
					continue
				}
				answered = b.at
				replies++
				stream, index = large, 0
			case 0:
				if _, key := inspectAU(b.data); !key {
					warmP++
				}
			case 1:
				i := len(got)
				video, key := inspectAU(b.data)
				if joined.IsZero() || b.at.After(joined.Add(joinBudget)) {
					t.Fatalf("Kech tomoshabin AU muddati buzildi: %d", i)
				}
				if firstSent.IsZero() || b.at.Before(firstSent) || !video || key != (i == 0) || picture(b.data) != picture(large[i]) {
					t.Fatalf("Kech tomoshabin AU tartibi yoki VCL mos emas: %d", i)
				}
				got = append(got, b.data)
			}
		}
	}
	if largeAUPixels(t, ctx, got) != want {
		t.Fatal("Tiklangan uchta kadr piksellari mos emas")
	}
	checkScreenRoster(t, ctx, admin, room, []string{"warm", "late"}, 1920, 1080)
	peers := []*sidecar{late, warm, pub}
	for _, p := range peers {
		p.in.Close()
	}
	for _, p := range peers {
		if err := p.cmd.Wait(); err != nil {
			t.Fatal("Jarayon toza yopilmadi", err)
		}
	}
	t.Logf("Kech tomoshabin: katta IDR va ikkita P 3/3, takroriy so‘rovga javoblar %d, EOF 3/3", replies)
}
