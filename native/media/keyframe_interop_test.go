package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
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
	"github.com/livekit/protocol/livekit"
)

const (
	lateSamples      = 6 // Birinchi mustaqil IDR va undan keyingi beshta AU.
	ordinaryInterval = 12 * time.Second
	joinBudget       = 8 * time.Second
)

type lateProfile struct{ width, height, fps int }

func (p lateProfile) gop() int { return p.fps * int(ordinaryInterval/time.Second) }

// 16×9 katak tanlangan profil o‘lchamiga kattalashtiriladi. Birinchi qatorda kadr raqami bor;
// qolgan kataklar ham raqamga bog‘liq. Dekoder natijasini xom manba bilan solishtiramiz.
func lateImage(index int) []byte {
	pixels := make([]byte, 16*9)
	state := uint32(index + 1)
	for i := range pixels {
		state = state*1664525 + 1013904223
		bit := state >> 31
		if i < 16 {
			bit = uint32(index) >> i & 1
		}
		pixels[i] = byte(32 + 192*bit)
	}
	return pixels
}

type lateEncoder struct {
	cmd *exec.Cmd
	out io.ReadCloser
	au  *bufio.Scanner
}

func startLateEncoder(t *testing.T, ctx context.Context, p lateProfile, index int) *lateEncoder {
	t.Helper()
	var raw bytes.Buffer
	for i := index; i <= p.gop(); i++ {
		raw.Write(lateImage(i))
	}
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-filter_threads", "1", "-f", "rawvideo",
		"-pix_fmt", "gray", "-s", "16x9", "-r", strconv.Itoa(p.fps), "-i", "pipe:0", "-vf",
		fmt.Sprintf("scale=%d:%d:flags=neighbor,format=yuv420p", p.width, p.height),
		"-c:v", "libx264", "-threads", "1", "-profile:v", "baseline", "-preset", "ultrafast", "-tune", "zerolatency",
		"-x264-params", fmt.Sprintf("aud=1:repeat-headers=1:keyint=%d:min-keyint=%d:scenecut=0", p.gop(), p.gop()),
		"-flush_packets", "1", "-f", "h264", "pipe:1")
	cmd.Stdin = &raw
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	au := bufio.NewScanner(out)
	au.Buffer(make([]byte, 8192), maxAU+5)
	aud := []byte{0, 0, 0, 1, 9}
	au.Split(func(data []byte, eof bool) (int, []byte, error) {
		if len(data) >= len(aud) {
			if !bytes.HasPrefix(data, aud) {
				return 0, nil, invalid
			}
			if next := bytes.Index(data[len(aud):], aud); next >= 0 {
				n := next + len(aud)
				return n, data[:n], nil
			}
		}
		if eof && len(data) > 0 {
			return len(data), data, nil
		}
		return 0, nil, nil
	})
	return &lateEncoder{cmd, out, au}
}

func (e *lateEncoder) close() {
	e.out.Close()
	e.cmd.Process.Kill()
	e.cmd.Wait()
}

// Xom Annex B oqimida ffprobe r_frame_rate qiymatini taxmin qiladi. Tezlikni
// enkoder chiqargan progressiv SPS ichidagi VUI vaqtidan tekshiramiz.
func checkLateBitstream(t *testing.T, ctx context.Context, p lateProfile, idr []byte) {
	t.Helper()
	ctx, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	probe := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-threads", "1", "-f", "h264", "-i", "pipe:0",
		"-select_streams", "v:0", "-show_entries", "stream=profile,width,height", "-of", "csv=p=0")
	probe.Stdin = bytes.NewReader(idr)
	info, err := probe.Output()
	if err != nil || strings.TrimSpace(string(info)) != fmt.Sprintf("Constrained Baseline,%d,%d", p.width, p.height) {
		t.Fatalf("H.264 profil yoki o‘lcham xato: %q (%v)", info, err)
	}
	trace := exec.CommandContext(ctx, "ffmpeg", "-v", "info", "-threads", "1", "-f", "h264", "-i", "pipe:0",
		"-frames:v", "1", "-c:v", "copy", "-bsf:v", "trace_headers", "-f", "null", "-")
	trace.Stdin = bytes.NewReader(idr)
	headers, err := trace.CombinedOutput()
	if err != nil {
		t.Fatalf("SPS tekshiruvi: %v", err)
	}
	values := make(map[string]string)
	for line := range strings.Lines(string(headers)) {
		f := strings.Fields(line)
		if n := len(f); n >= 4 && f[n-2] == "=" {
			values[f[n-4]] = f[n-1]
		}
	}
	if values["frame_mbs_only_flag"] != "1" || values["fixed_frame_rate_flag"] != "1" ||
		values["num_units_in_tick"] != "1" || values["time_scale"] != strconv.Itoa(2*p.fps) {
		t.Fatalf("SPS VUI %d fps progressiv oqimga mos emas", p.fps)
	}
	t.Logf("H.264 Constrained Baseline: %d×%d, %d fps", p.width, p.height, p.fps)
}

type lateBlock struct {
	from int
	data []byte
	at   time.Time
	err  error
}

// Qabul soati asosiy test goroutinasi bo‘shashganida emas, butun blok o‘qilishi bilan olinadi.
func readLateBlocks(ctx context.Context, r io.Reader, from, keep int, limit uint32, results chan<- lateBlock) {
	for n := 0; ; n++ {
		b, err := readBlock(r, limit)
		at := time.Now()
		if n < keep || err != nil {
			select {
			case results <- lateBlock{from, b, at, err}:
			case <-ctx.Done():
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func decodeLate(ctx context.Context, p lateProfile, data []byte, indices []int) error {
	// Asl o‘lchamda crop hech narsani kesmaydi. Boshqa o‘lchamda kenglik kirishdan
	// katta bo‘lib, filtr xato qaytaradi. Shundan keyingina piksel kataklari kichraytiriladi.
	filter := fmt.Sprintf("crop=w='if(eq(iw,%d)*eq(ih,%d),iw,iw+2)':h=ih,scale=16:9:flags=neighbor,format=gray", p.width, p.height)
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-xerror", "-err_detect", "explode", "-threads", "1",
		"-f", "h264", "-i", "pipe:0", "-filter_threads", "1", "-vf", filter,
		"-fps_mode", "passthrough", "-threads", "1", "-f", "rawvideo", "pipe:1")
	cmd.Stdin = bytes.NewReader(data)
	got, err := cmd.Output()
	if err != nil || len(got) != len(indices)*16*9 {
		return fmt.Errorf("dekodlangan kadr soni xato: %d/%d (%v)", len(got)/(16*9), len(indices), err)
	}
	for i, index := range indices {
		for j, want := range lateImage(index) {
			d := int(got[i*16*9+j]) - int(want)
			if d < -8 || d > 8 {
				return fmt.Errorf("kadr %d belgisi mos emas: katak %d", index, j)
			}
		}
	}
	return nil
}

func TestLateWatchKeyframe(t *testing.T) { checkLateProfiles(t, 1) }

func checkLateProfiles(t *testing.T, lateCount int) {
	t.Helper()
	for _, p := range []lateProfile{{1280, 720, 15}, {1920, 1080, 30}} {
		t.Run(fmt.Sprintf("%dp%d", p.height, p.fps), func(t *testing.T) { checkLateWatchers(t, lateCount, p) })
	}
}

func checkLateWatchers(t *testing.T, lateCount int, p lateProfile) {
	t.Helper()
	dir, bin := os.Getenv("B02_TEST_DIR"), os.Getenv("B02_TEST_BIN")
	if dir != "/dev/shm" || bin != "/tmp/b02-media" {
		t.Skip("test-interop.sh fixture talab qilinadi")
	}
	if lateCount != 1 && lateCount != 29 {
		t.Fatal("1 yoki 29 ta kech tomoshabin kerak")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	var upgrades atomic.Int32
	lateSignal := make(chan time.Time, 1)
	gateway, admin, secret := syntheticHub(t, dir, func() bool {
		if upgrades.Add(1) == 3 {
			lateSignal <- time.Now()
		}
		return false
	})
	room := uuid.NewString()
	if _, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: room}); err != nil {
		t.Fatal("sinov xonasi yaratilmadi")
	}
	t.Cleanup(func() {
		c, stop := context.WithTimeout(context.Background(), 3*time.Second)
		defer stop()
		if _, err := admin.DeleteRoom(c, &livekit.DeleteRoomRequest{Room: room}); err != nil {
			t.Error("sinov xonasi o‘chirilmadi")
		}
	})
	spawn := func(role, name string) *sidecar {
		h := hello{Origin: gateway.URL, URL: "wss" + strings.TrimPrefix(gateway.URL, "https"), Room: room, Role: role,
			Token: participantToken(t, secret, role, name, room), FPS: p.fps, KeyframeFeedback: keyframeOption(role == "publish")}
		return startChild(t, ctx, bin, filepath.Join(dir, "ca.pem"), h)
	}

	// Odatiy oqimning keyingi IDR chegarasini aynan shu enkoder bilan tekshiramiz.
	lateGOP := p.gop()
	encoder := startLateEncoder(t, ctx, p, 0)
	defer func() { encoder.close() }()
	var ordinary [][]byte
	for encoder.au.Scan() {
		video, key := inspectAU(encoder.au.Bytes())
		i := len(ordinary)
		if !video || key != (i == 0 || i == lateGOP) {
			t.Fatalf("odatiy GOP buzildi: %d", i)
		}
		ordinary = append(ordinary, bytes.Clone(encoder.au.Bytes()))
	}
	if encoder.au.Err() != nil || len(ordinary) != lateGOP+1 {
		t.Fatal("odatiy GOP to‘liq yaratilmagan")
	}
	checkLateBitstream(t, ctx, p, ordinary[0])

	publisher := spawn("publish", "teacher")
	ack, err := readBlock(publisher.out, 16)
	if err != nil || string(ack) != "published" {
		t.Fatal("birinchi blok published bo‘lishi kerak")
	}
	controls := make(chan lateBlock, 32)
	go readLateBlocks(ctx, publisher.out, -1, lateGOP+1, 16, controls)
	stream := make(chan lateBlock, (lateCount+1)*lateSamples)
	type viewer struct {
		child                                    *sidecar
		started, received, firstDecoded, decoded time.Time
		indices                                  []int
		clip                                     []byte
	}
	viewers := make([]viewer, lateCount+1)
	watchIDs := make([]string, len(viewers))
	startWatch := func(i int) {
		watchIDs[i] = fmt.Sprintf("watch-%02d", i)
		viewers[i].started = time.Now()
		viewers[i].child = spawn("watch", watchIDs[i])
		keep := lateSamples
		if i == 0 {
			keep = lateGOP
		}
		go readLateBlocks(ctx, viewers[i].child.out, i, keep, maxAU, stream)
	}
	startWatch(0)

	type source struct {
		i             int
		at, requested time.Time
		key           bool
	}
	var sent []source
	indices := map[[32]byte]int{}
	type decoded struct {
		viewer int
		first  bool
		at     time.Time
		err    error
	}
	decodes := make(chan decoded, lateCount*2)
	slots := make(chan struct{}, 3)
	checkDecode := func(id int, clip []byte, pictures []int) {
		deadline := viewers[id].started.Add(joinBudget)
		go func() {
			decodeCtx, stop := context.WithDeadline(ctx, deadline)
			defer stop()
			select {
			case slots <- struct{}{}:
			case <-decodeCtx.Done():
				decodes <- decoded{id, len(pictures) == 1, time.Now(), decodeCtx.Err()}
				return
			}
			err := decodeLate(decodeCtx, p, clip, pictures)
			decodes <- decoded{id, len(pictures) == 1, time.Now(), err}
			<-slots
		}()
	}

	var pending, lastRequest, natural, lateUpgrade time.Time
	var warmP, warmLast, early, feedback, forced, complete int
	tick := time.NewTicker(time.Second / time.Duration(p.fps))
	defer tick.Stop()
	for complete < 2*lateCount {
		select {
		case <-ctx.Done():
			t.Fatal("kech ulanish sinovi muddati tugadi")
		case b := <-controls:
			if b.err != nil || string(b.data) != "keyframe" {
				t.Fatal("nashr boshqaruv bloki xato")
			}
			if viewers[1].started.IsZero() || b.at.Before(viewers[1].started) {
				early++
			} else {
				feedback++
			}
			lastRequest = b.at
			if pending.IsZero() {
				pending = b.at
			}
		case <-tick.C:
			i := len(sent)
			for n := 1; n < len(viewers); n++ {
				v := &viewers[n]
				if !v.started.IsZero() && time.Since(v.started) > joinBudget && (v.firstDecoded.IsZero() || v.decoded.IsZero()) {
					t.Fatalf("watch-%02d: %s ichida %d/%d AU, mustaqil dekod=%t, ketma-ket dekod=%t", n, joinBudget, len(v.indices), lateSamples, !v.firstDecoded.IsZero(), !v.decoded.IsZero())
				}
			}
			if i >= lateGOP || (!natural.IsZero() && !time.Now().Before(natural)) {
				t.Fatalf("odatiy IDR gacha dekod tugamadi: kadr %d, jonli qabul %d, kech qabul %d, dekod %d/%d, dastlabki/kech so‘rov %d/%d", i, warmLast, len(viewers[1].indices), complete, 2*lateCount, early, feedback)
			}
			if !pending.IsZero() {
				// So‘rov kelgach, aynan navbatdagi tasvir uchun yangi enkoder SPS/PPS/IDR yaratadi.
				encoder.close()
				encoder = startLateEncoder(t, ctx, p, i)
				forced++
			}
			var au []byte
			if forced == 0 {
				au = ordinary[i]
			} else {
				if !encoder.au.Scan() {
					t.Fatal("yangi enkoder AU bermadi")
				}
				au = encoder.au.Bytes()
			}
			video, key := inspectAU(au)
			if !video || key != (i == 0 || !pending.IsZero()) {
				t.Fatalf("rejasiz yoki yetishmagan IDR: %d", i)
			}
			hash := picture(au)
			if _, exists := indices[hash]; exists {
				t.Fatalf("takroriy sintetik tasvir: %d", i)
			}
			indices[hash] = i
			at := time.Now()
			if err := writeBlock(publisher.in, au); err != nil {
				t.Fatal("nashr AU kanali yopildi")
			}
			sent = append(sent, source{i, at, pending, key})
			if i == 0 {
				natural = at.Add(ordinaryInterval)
			} else if key {
				t.Logf("Majburiy IDR %d: so‘rov %d ms, yozish %d ms", i, pending.Sub(sent[0].at).Milliseconds(), at.Sub(sent[0].at).Milliseconds())
			}
			pending = time.Time{}
			if viewers[1].started.IsZero() && warmP >= 8 && i-warmLast <= 4 && at.Sub(sent[0].at) >= 2*time.Second &&
				at.Sub(lastRequest) >= 1500*time.Millisecond && len(controls) == 0 {
				if upgrades.Load() != 2 {
					t.Fatal("kech ulanishdan oldin nashrchi va bitta jonli tomoshabin kutilgan")
				}
				t.Logf("Kech ulanish oldidan: %d AU yuborildi, jonli tomoshabin %d ta ketma-ket P kadr oldi, dastlabki so‘rovlar %d", i+1, warmP, early)
				for n := 1; n <= lateCount; n++ {
					startWatch(n)
				}
			}
		case b := <-stream:
			if b.err != nil {
				t.Fatalf("tomoshabin %d kanali yopildi", b.from)
			}
			i, ok := indices[picture(b.data)]
			if !ok {
				t.Fatalf("tomoshabin %d tasviri yuborilmagan", b.from)
			}
			s := sent[i]
			if b.from == 0 {
				if s.key {
					t.Logf("Jonli tomoshabin to‘liq IDR %d oldi", i)
				}
				if !s.key && i == warmLast+1 {
					warmP++
				} else {
					warmP = 0
				}
				warmLast = i
				continue
			}
			v := &viewers[b.from]
			if len(v.indices) == 0 {
				// Track so‘rovlari birlashtiriladi; lateUpgrade guruhning birinchi WSS ulanishidir.
				if lateUpgrade.IsZero() {
					select {
					case lateUpgrade = <-lateSignal:
					default:
						t.Fatal("kech WSS so‘rovi kuzatilmadi")
					}
				}
				_, key := inspectAU(b.data)
				if !key || !s.key || s.requested.Before(lateUpgrade) || s.at.Before(v.started) ||
					s.at.Before(s.requested) || b.at.Before(s.at) {
					t.Fatalf("tomoshabin %d: birinchi AU %d kech so‘rovning yangi SPS/PPS/IDR kadri emas", b.from, i)
				}
				v.received = b.at
				checkDecode(b.from, b.data, []int{i})
			} else if i != v.indices[len(v.indices)-1]+1 {
				t.Fatalf("tomoshabin %d: kadr tartibi buzildi", b.from)
			}
			v.indices = append(v.indices, i)
			v.clip = append(v.clip, b.data...)
			if len(v.indices) == lateSamples {
				checkDecode(b.from, v.clip, v.indices)
			}
		case d := <-decodes:
			if d.err != nil || !d.at.Before(natural) || d.at.After(viewers[d.viewer].started.Add(joinBudget)) {
				t.Fatalf("tomoshabin %d: belgilangan muddatda dekod bajarilmadi: %v", d.viewer, d.err)
			}
			if d.first {
				viewers[d.viewer].firstDecoded = d.at
			} else {
				viewers[d.viewer].decoded = d.at
			}
			complete++
		}
	}

	var joinFirst, requestFirst, joinDecode []time.Duration
	for n := 1; n <= lateCount; n++ {
		v := viewers[n]
		s := sent[v.indices[0]]
		joinFirst = append(joinFirst, v.received.Sub(v.started))
		requestFirst = append(requestFirst, v.received.Sub(s.requested))
		joinDecode = append(joinDecode, v.firstDecoded.Sub(v.started))
		offset := func(at time.Time) int64 { return at.Sub(sent[0].at).Milliseconds() }
		t.Logf("watch-%02d: AU %d..%d; umumiy soatda ms: start=%d keyframe=%d yozish=%d qabul=%d dekod1=%d dekod%d=%d", n, s.i, v.indices[lateSamples-1], offset(v.started), offset(s.requested), offset(s.at), offset(v.received), offset(v.firstDecoded), lateSamples, offset(v.decoded))
	}
	for _, metric := range []struct {
		name    string
		samples []time.Duration
	}{{"watch→birinchi AU", joinFirst}, {"keyframe→birinchi AU", requestFirst}, {"watch→mustaqil dekod", joinDecode}} {
		slices.Sort(metric.samples)
		t.Logf("%s: n=%d p95=%s max=%s", metric.name, lateCount, metric.samples[(95*lateCount+99)/100-1].Round(time.Millisecond), metric.samples[lateCount-1].Round(time.Millisecond))
	}
	t.Logf("Oddiy GOP %d AU / %s, dastlabki/kech keyframe bloklari %d/%d, majburiy IDR %d", lateGOP, ordinaryInterval, early, feedback, forced)
	checkScreenRoster(t, ctx, admin, room, watchIDs, p.width, p.height)
	for _, v := range viewers {
		v.child.in.Close()
	}
	publisher.in.Close()
	for _, v := range viewers {
		if err := v.child.cmd.Wait(); err != nil {
			t.Fatal("tomoshabin toza yopilmadi", err)
		}
	}
	if err := publisher.cmd.Wait(); err != nil {
		t.Fatal("publisher toza yopilmadi", err)
	}
	t.Logf("stdin EOF: %d/%d jarayon xatosiz chiqdi; %d ta kech tomoshabinning har biri 1 ta mustaqil IDR va %d ta ketma-ket AU dekodladi", len(viewers)+1, len(viewers)+1, lateCount, lateSamples)
}
