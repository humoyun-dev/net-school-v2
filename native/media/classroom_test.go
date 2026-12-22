//go:build classroom

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/livekit"
	lk "github.com/livekit/server-sdk-go/v2"
)

const (
	classSize = 30
	classFPS  = 15
	// Klip takrorlanadi: uzun sinovda ham FFmpeg xotirasi chegaralangan.
	clipFrames = 30 * classFPS
)

type arrival struct {
	clip int // klipdagi indeks, -1 noma'lum
	at   time.Time
}

type watcher struct {
	id      string
	child   *sidecar
	samples []arrival
	readErr error
}

func (w *watcher) collect(indices map[[32]byte]int, limit int) {
	for {
		au, err := readBlock(w.child.out, maxAU)
		at := time.Now()
		if err != nil {
			if err != io.EOF {
				w.readErr = err
			}
			return
		}
		i, ok := indices[picture(au)]
		if !ok {
			i = -1
		}
		// Nosoz oqimda ham xotira chegaralangan. Qolgan stdout yopilguncha o'qiladi.
		if len(w.samples) >= limit {
			w.readErr = invalid
			continue
		}
		w.samples = append(w.samples, arrival{i, at})
	}
}

type classroom struct {
	name, id  string
	watchIDs  []string
	watchers  []watcher
	readers   sync.WaitGroup
	publisher *sidecar
	started   time.Time
	// Faqat yuboruvchi goroutine yozadi, u tugagach o'qiladi.
	sent    []time.Time
	sendErr error
}

func envNumber(t *testing.T, name string, fallback int) int {
	t.Helper()
	text := os.Getenv(name)
	if text == "" {
		return fallback
	}
	n, err := strconv.Atoi(text)
	if err != nil || n < 1 {
		t.Fatalf("%s musbat butun son bo'lishi kerak", name)
	}
	return n
}

// Ichki LiveKit (sinov proksisi orqali) yoki B02_LIVEKIT_URL dagi tashqi wss server.
func classroomHub(t *testing.T, dir string) (origin, ca, secret string, admin *lk.RoomServiceClient) {
	t.Helper()
	external := os.Getenv("B02_LIVEKIT_URL")
	if external == "" {
		gateway, admin, secret := syntheticHub(t, dir, nil)
		return gateway.URL, filepath.Join(dir, "ca.pem"), secret, admin
	}
	origin = "https://" + strings.TrimPrefix(external, "wss://")
	secret, tokenKey = os.Getenv("LIVEKIT_API_SECRET"), os.Getenv("LIVEKIT_API_KEY")
	api := os.Getenv("B02_LIVEKIT_ADMIN_URL")
	if api == "" {
		api = origin
	}
	// CA faylini sinov jarayoni ham, sidecar ham SSL_CERT_FILE orqali oladi. TLS tekshiruvi o'chirilmaydi.
	return origin, "/tmp/lk-ca.pem", secret, lk.NewRoomServiceClient(api, tokenKey, secret)
}

// Birinchi jarayonni ishga tushirishdan nashr tasdig'igacha: xona, 30 tomoshabin, bitta nashriyotchi.
func openClassroom(t *testing.T, ctx context.Context, name, origin, ca, secret string, admin *lk.RoomServiceClient,
	indices map[[32]byte]int, limit int) *classroom {
	t.Helper()
	c := &classroom{name: name, id: uuid.NewString(), watchers: make([]watcher, classSize), watchIDs: make([]string, classSize)}
	if _, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: c.id, DepartureTimeout: 10}); err != nil {
		t.Fatalf("%s: sinov xonasi ochilmadi: %v", name, err)
	}
	// Faqat o'zimiz ochgan xona o'chiriladi.
	t.Cleanup(func() {
		stop, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if _, err := admin.DeleteRoom(stop, &livekit.DeleteRoomRequest{Room: c.id}); err != nil {
			t.Errorf("%s: sinov xonasi o'chirilmadi", name)
			return
		}
		list, err := admin.ListRooms(stop, &livekit.ListRoomsRequest{Names: []string{c.id}})
		if err != nil || len(list.Rooms) != 0 {
			t.Errorf("%s: o'chirilgan xona holati tasdiqlanmadi", name)
		}
	})
	spawn := func(role, id string) *sidecar {
		h := hello{Origin: origin, URL: "wss" + strings.TrimPrefix(origin, "https"), Room: c.id,
			Role: role, Token: participantToken(t, secret, role, id, c.id), FPS: classFPS}
		return startChild(t, ctx, os.Getenv("B02_TEST_BIN"), ca, h)
	}
	c.started = time.Now()
	for i := range c.watchers {
		w := &c.watchers[i]
		w.id = fmt.Sprintf("watch-%02d", i+1)
		c.watchIDs[i] = w.id
		w.child = spawn("watch", w.id)
		c.readers.Go(func() { w.collect(indices, limit) })
	}
	c.publisher = spawn("publish", "teacher")
	ack, err := readBlock(c.publisher.out, 16)
	if err != nil || string(ack) != "published" {
		t.Fatalf("%s: trek nashr qilinmadi (CA, URL, API kaliti va media portlarini tekshiring)", name)
	}
	return c
}

// `loaded` yopilgach yana `frames` kadr uzatadi: hamma xona ulangandan keyin to'liq yuklama shuncha davom etadi.
func (c *classroom) send(ctx context.Context, units [][]byte, frames int, loaded <-chan struct{}) {
	ticker := time.NewTicker(time.Second / classFPS)
	defer ticker.Stop()
	left := -1
	for i := 0; left != 0; i++ {
		select {
		case <-ctx.Done():
			c.sendErr = errors.New("uzatish muddati tugadi")
			return
		case <-ticker.C:
		}
		if left < 0 {
			select {
			case <-loaded:
				left = frames
			default:
			}
		}
		c.sent = append(c.sent, time.Now())
		if err := writeBlock(c.publisher.in, units[i%len(units)]); err != nil {
			c.sendErr = fmt.Errorf("%d AU dan so'ng nashr kanali yopildi", i)
			return
		}
		if left > 0 {
			left--
		}
	}
}

// Yo'qolgan yoki kech kadrli oqimda ham AU ning umumiy raqami: kutilganiga (oxirgi+1) eng yaqin takror.
// Birinchi AU uchun kelish paytigacha yuborilgan eng oxirgisi. Topilmasa -1.
func sequence(clip, n, last int, sent []time.Time, at time.Time) int {
	if clip < 0 {
		return -1
	}
	g := clip
	if last < 0 {
		for g+n < len(sent) && !sent[g+n].After(at) {
			g += n
		}
	} else {
		g = last + 1 + ((clip-last-1)%n+n)%n
		if g-last > n/2 {
			g -= n
		}
	}
	if g < 0 || g >= len(sent) {
		return -1
	}
	return g
}

// Bitta umumiy o'lchov oynasi tugagach xona hisoboti. Qiymatlar o'rtachalanmaydi: har xona va eng yomon tomoshabin.
type roomReport struct {
	first, pipe time.Duration // birinchi AU p95 va eng katta kanal p95
	loss        float64       // boshlanishdan keyin yo'qolgan AU ulushi, %
	seeing      int
}

// Birinchi kadrgacha bo'lgan vaqt xonaning barcha bolalari uchun bitta boshlanish nuqtasidan hisoblanadi.
func TestClassroom(t *testing.T) {
	dir := os.Getenv("B02_TEST_DIR")
	if os.Getenv("B02_TEST_CLASSROOM") != "1" || dir != "/dev/shm" || os.Getenv("B02_TEST_BIN") != "/tmp/b02-media" {
		t.Skip("test-interop.sh --classroom kerak")
	}
	rooms, seconds := envNumber(t, "B02_ROOMS", 1), envNumber(t, "B02_SECONDS", 6)
	frames := seconds * classFPS
	// Har xonaning ulanishiga 10 s gacha; qolgani yuklama va yakunlash.
	ctx, cancel := context.WithTimeout(t.Context(), time.Duration(60+10*rooms+seconds)*time.Second)
	defer cancel()
	origin, ca, secret, admin := classroomHub(t, dir)

	// O'qituvchi enkoderi 720p/15 uchun 3 Mbit/s beradi (MfEncoderBackend.cs).
	units, indices := syntheticClip(t, ctx, "1280x720", classFPS, min(frames, clipFrames), "-b:v", "3000k", "-maxrate", "3000k", "-bufsize", "3000k")
	size := 0
	for _, au := range units {
		size += len(au)
	}
	mbit := float64(size*8*classFPS) / float64(len(units)) / 1e6
	t.Logf("%d xona x %d tomoshabin, 720p/15 %.1f Mbit/s; SFU chiqishi taxminan %.0f Mbit/s", rooms, classSize, mbit, mbit*float64(classSize*rooms))

	loaded := make(chan struct{})
	var senders sync.WaitGroup
	classes := make([]*classroom, rooms)
	for i := range classes {
		limit := 2 * (frames + 10*rooms*classFPS)
		c := openClassroom(t, ctx, fmt.Sprintf("xona-%02d", i+1), origin, ca, secret, admin, indices, limit)
		classes[i] = c
		if i == rooms-1 {
			close(loaded)
			t.Logf("barcha %d xona yuklandi (%s UTC): endi %d s to'liq yuklama", rooms, time.Now().UTC().Format(time.TimeOnly), seconds)
		}
		senders.Go(func() { c.send(ctx, units, frames, loaded) })
	}
	senders.Wait()
	// Bitta umumiy o'lchov oynasi. Oxirgi kadr uchun hamma bolaga bir xil 1 s beriladi.
	cutoff := time.Now().Add(time.Second)
	for _, c := range classes {
		checkScreenRoster(t, ctx, admin, c.id, c.watchIDs, 1280, 720)
	}
	select {
	case <-ctx.Done():
		t.Fatal("qabul muddati tugadi")
	case <-time.After(time.Until(cutoff)):
	}
	for _, c := range classes {
		for i := range c.watchers {
			c.watchers[i].child.in.Close()
		}
	}

	var worst roomReport
	worst.seeing = classSize
	seeing := 0
	for _, c := range classes {
		c.readers.Wait()
		r := reportClassroom(t, c, len(units), cutoff, rooms == 1)
		seeing += r.seeing
		worst.first, worst.pipe, worst.loss = max(worst.first, r.first), max(worst.pipe, r.pipe), max(worst.loss, r.loss)

		clean := 0
		for _, w := range c.watchers {
			if err := w.child.cmd.Wait(); err == nil {
				clean++
			}
		}
		c.publisher.in.Close()
		tail, err := io.ReadAll(io.LimitReader(c.publisher.out, 1))
		if err != nil || len(tail) != 0 {
			t.Errorf("%s: nashriyotchi chiqishida ortiqcha ma'lumot", c.name)
		}
		if err := c.publisher.cmd.Wait(); err == nil {
			clean++
		}
		if clean != classSize+1 {
			t.Errorf("%s: xatosiz chiqqan jarayonlar %d/%d", c.name, clean, classSize+1)
		}
		empty, stop := context.WithTimeout(ctx, 3*time.Second)
		for {
			p, err := admin.ListParticipants(empty, &livekit.ListParticipantsRequest{Room: c.id})
			if err == nil && len(p.Participants) == 0 {
				break
			}
			select {
			case <-empty.Done():
				t.Fatalf("%s: SFU xonasi bo'shamadi", c.name)
			case <-time.After(100 * time.Millisecond):
			}
		}
		stop()
		t.Logf("%s: stdin EOF: %d/%d jarayon xatosiz chiqdi, SFU xonasida 0 ishtirokchi", c.name, clean, classSize+1)
	}
	t.Logf("JAMI: kadr olgan tomoshabin %d/%d; eng yomon xona: birinchi AU p95=%s, kanal p95=%s, yo'qotish %.3f %%",
		seeing, rooms*classSize, worst.first.Round(time.Millisecond), worst.pipe.Round(time.Millisecond), worst.loss)
}

// Bitta tomoshabin avvaldan ulangan. Qolgan 29 tasi dars davomida birga kiradi.
func TestClassroomLateJoin(t *testing.T) {
	if os.Getenv("B02_TEST_CLASSROOM") != "1" || os.Getenv("B02_TEST_DIR") != "/dev/shm" ||
		os.Getenv("B02_TEST_BIN") != "/tmp/b02-media" {
		t.Skip("test-interop.sh --classroom kerak")
	}
	checkLateProfiles(t, classSize-1)
}

func p95(values []time.Duration) time.Duration {
	sorted := slices.Clone(values)
	slices.Sort(sorted)
	return sorted[(95*len(sorted)+99)/100-1]
}

// Noyob tasdiqlangan AU indekslari. Bo'shliqlar boshlanish, o'rta va oxirgi yo'qotishlarni ham ko'rsatadi.
func indexRanges(seen []bool) string {
	var ranges []string
	for i := 0; i < len(seen); i++ {
		if !seen[i] {
			continue
		}
		start := i
		for i+1 < len(seen) && seen[i+1] {
			i++
		}
		s := strconv.Itoa(start)
		if start < i {
			s += "-" + strconv.Itoa(i)
		}
		ranges = append(ranges, s)
	}
	if len(ranges) == 0 {
		return "—"
	}
	return strings.Join(ranges, ",")
}

func reportClassroom(t *testing.T, c *classroom, clip int, cutoff time.Time, detail bool) roomReport {
	t.Helper()
	sent := c.sent
	if c.sendErr != nil {
		t.Errorf("%s: %v", c.name, c.sendErr)
	}
	if len(sent) < 2 {
		t.Errorf("%s: kadr uzatilmadi", c.name)
		return roomReport{}
	}
	lastSend := sent[len(sent)-1]
	// Nashriyotchi ortda qolsa SFU va'da qilingan yuklamani olmagan.
	if span, ideal := lastSend.Sub(sent[0]), time.Duration(len(sent)-1)*time.Second/classFPS; span > ideal+ideal/20+time.Second {
		t.Errorf("%s: nashr %d kadr/s ni ushlay olmadi: %d AU %s da", c.name, classFPS, len(sent), span.Round(time.Millisecond))
	}
	all := make([]int, len(sent))
	liveBins := make([]int, int(lastSend.Sub(sent[0])/time.Second)+1)
	var firstTimes []time.Duration
	var frameless []string
	var out roomReport
	var total, latest, expected, lost, worstLost, startMax int
	worstViewer, slowest := "—", "—"
	var orderAll, duplicateAll, unknownAll int
	if detail {
		t.Log("ID | olingan | yetishmagan | AU indekslari | tartib xatosi | takror | noma'lum | kech | boshlanishdan keyin yo'qolgan | birinchi ms | kanal p95 ms")
	}
	for i, w := range c.watchers {
		seen := make([]bool, len(sent))
		var deltas []time.Duration
		order, duplicate, unknown, late, last, start := 0, 0, 0, 0, -1, -1
		var first time.Duration
		lastBin := -1
		for _, s := range w.samples {
			if s.at.After(cutoff) {
				late++
				continue
			}
			g := sequence(s.clip, clip, last, sent, s.at)
			if g < 0 {
				unknown++
				continue
			}
			if g < last {
				order++
			}
			last = g
			if seen[g] {
				duplicate++
				continue
			}
			seen[g] = true
			all[g]++
			// Bir soniyalik umumiy oraliqlar faqat uzatish vaqtini qamraydi. Yakuniy kutish bu isbotga kirmaydi.
			if !s.at.Before(sent[0]) && !s.at.After(lastSend) {
				bin := int(s.at.Sub(sent[0]) / time.Second)
				if bin != lastBin {
					liveBins[bin]++
					lastBin = bin
				}
			}
			if len(deltas) == 0 {
				first, start = s.at.Sub(c.started), g
			}
			deltas = append(deltas, s.at.Sub(sent[g]))
		}
		n := len(deltas)
		total += n
		orderAll, duplicateAll, unknownAll = orderAll+order, duplicateAll+duplicate, unknownAll+unknown
		missed := 0
		firstMS, pipeMS := "—", "—"
		if n == 0 {
			frameless = append(frameless, w.id)
		} else {
			// Ulanishgacha o'tgan AU (boshlanish) yo'qotish emas: u birinchi AU vaqtida ko'rinadi.
			for _, ok := range seen[start:] {
				if !ok {
					missed++
				}
			}
			expected, lost, startMax = expected+len(sent)-start, lost+missed, max(startMax, start)
			if missed > worstLost {
				worstLost, worstViewer = missed, w.id
			}
			pipe := p95(deltas)
			if pipe > out.pipe {
				out.pipe, slowest = pipe, w.id
			}
			if len(firstTimes) == 0 || first > slices.Max(firstTimes) {
				latest = i
			}
			firstTimes = append(firstTimes, first)
			firstMS = strconv.FormatInt(first.Round(time.Millisecond).Milliseconds(), 10)
			pipeMS = strconv.FormatInt(pipe.Round(time.Millisecond).Milliseconds(), 10)
		}
		if detail {
			t.Logf("%s | %d | %d | %s | %d | %d | %d | %d | %d | %s | %s", w.id, n, len(sent)-n, indexRanges(seen), order, duplicate, unknown, late, missed, firstMS, pipeMS)
		}
		if w.readErr != nil || order+duplicate+unknown != 0 {
			t.Errorf("%s: %s oqimida kadr yoki tartib xatosi (tartib %d, takror %d, noma'lum %d)", c.name, w.id, order, duplicate, unknown)
		}
	}
	common := make([]bool, len(sent))
	for i, n := range all {
		common[i] = n == classSize
	}
	full := 0
	for _, n := range liveBins {
		if n == classSize {
			full++
		}
	}
	out.seeing = len(firstTimes)
	if expected > 0 {
		out.loss = 100 * float64(lost) / float64(expected)
	}
	if len(firstTimes) > 0 {
		out.first = p95(firstTimes)
	}
	if detail {
		t.Logf("urinish=%d, qabul=%d, AU=%d/%d, hammada bir xil oynada=%s", len(c.watchers), len(firstTimes), total, len(c.watchers)*len(sent), indexRanges(common))
		if len(firstTimes) > 0 {
			t.Logf("birinchi AU p95=%s, oxirgisi=%s (%s), eng katta kanal p95=%s", out.first.Round(time.Millisecond), slices.Max(firstTimes).Round(time.Millisecond), c.watchers[latest].id, out.pipe.Round(time.Millisecond))
		}
		t.Logf("uzatish davomida bir soniyalik oraliqlarda noyob kadr olgan tomoshabinlar: %v", liveBins)
	}
	t.Logf("%s: kadr olgan %d/%d | birinchi AU p95=%s | kanal p95 (eng yomon %s)=%s | yo'qotish %d/%d AU = %.3f %% (eng yomon %s: %d) | boshlanishda yetishmagan ko'pi bilan %d AU | tartib %d, takror %d, noma'lum %d | %d/%d soniyada 30/30",
		c.name, len(firstTimes), classSize, out.first.Round(time.Millisecond), slowest, out.pipe.Round(time.Millisecond),
		lost, expected, out.loss, worstViewer, worstLost, startMax, orderAll, duplicateAll, unknownAll, full, len(liveBins))
	if len(frameless) > 0 {
		t.Errorf("%s: birorta kadr olmagan tomoshabinlar: %s", c.name, strings.Join(frameless, ", "))
	}
	if lost > 0 {
		t.Errorf("%s: boshlanishdan keyin %d AU yo'qoldi (eng yomon %s: %d)", c.name, lost, worstViewer, worstLost)
	}
	if !slices.Contains(common, true) || !slices.Contains(liveBins, classSize) {
		t.Errorf("%s: 30 jarayonning bitta oynada umumiy AU olishi tasdiqlanmadi", c.name)
	}
	return out
}
