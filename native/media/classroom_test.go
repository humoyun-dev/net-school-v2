//go:build classroom

package main

import (
	"context"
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
	classSize   = 30
	classFPS    = 15
	classFrames = 6 * classFPS
)

type arrival struct {
	index int
	at    time.Time
}

type watcher struct {
	id      string
	child   *sidecar
	samples []arrival
	readErr error
}

func (w *watcher) collect(indices map[[32]byte]int) {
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
		if len(w.samples) >= 2*classFrames {
			w.readErr = invalid
			continue
		}
		w.samples = append(w.samples, arrival{i, at})
	}
}

// Birinchi kadrgacha bo'lgan vaqt barcha bolalar uchun bitta boshlanish nuqtasidan hisoblanadi.
func TestClassroom(t *testing.T) {
	dir := os.Getenv("B02_TEST_DIR")
	if os.Getenv("B02_TEST_CLASSROOM") != "1" || dir != "/dev/shm" || os.Getenv("B02_TEST_BIN") != "/tmp/b02-media" {
		t.Skip("test-interop.sh --classroom kerak")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	gateway, admin, secret := syntheticHub(t, dir, nil)
	room := uuid.NewString()
	if _, err := admin.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: room, DepartureTimeout: 10}); err != nil {
		t.Fatal("sinov xonasi ochilmadi")
	}
	t.Cleanup(func() {
		c, stop := context.WithTimeout(context.Background(), 3*time.Second)
		defer stop()
		if _, err := admin.DeleteRoom(c, &livekit.DeleteRoomRequest{Room: room}); err != nil {
			t.Error("sinov xonasi o'chirilmadi")
			return
		}
		list, err := admin.ListRooms(c, &livekit.ListRoomsRequest{Names: []string{room}})
		if err != nil || len(list.Rooms) != 0 {
			t.Error("o'chirilgan xona holati tasdiqlanmadi")
			return
		}
		t.Log("SFU: xona o'chirilgach qidiruvda 0 ta xona")
	})

	units, indices := syntheticClip(t, ctx, "1280x720", classFPS, classFrames)
	spawn := func(role, id string) *sidecar {
		h := hello{Origin: gateway.URL, URL: "wss" + strings.TrimPrefix(gateway.URL, "https"), Room: room,
			Role: role, Token: participantToken(t, secret, role, id, room), FPS: classFPS}
		return startChild(t, ctx, os.Getenv("B02_TEST_BIN"), filepath.Join(dir, "ca.pem"), h)
	}
	var readers sync.WaitGroup
	watchers := make([]watcher, classSize)
	started := time.Now()
	for i := range watchers {
		w := &watchers[i]
		w.id = fmt.Sprintf("watch-%02d", i+1)
		w.child = spawn("watch", w.id)
		readers.Go(func() { w.collect(indices) })
	}
	publisher := spawn("publish", "teacher")
	ack, err := readBlock(publisher.out, 16)
	if err != nil || string(ack) != "published" {
		t.Fatal("trek nashr qilinmadi")
	}

	sent := make([]time.Time, classFrames)
	ticker := time.NewTicker(time.Second / classFPS)
	defer ticker.Stop()
	for i, au := range units {
		select {
		case <-ctx.Done():
			t.Fatal("uzatish muddati tugadi")
		case <-ticker.C:
		}
		sent[i] = time.Now()
		if err := writeBlock(publisher.in, au); err != nil {
			t.Fatalf("%d AU dan so'ng nashr kanali yopildi", i)
		}
	}
	// Bitta umumiy o'lchov oynasi. Oxirgi kadr uchun hamma bolaga bir xil 1 s beriladi.
	cutoff := time.Now().Add(time.Second)
	checkRoster(t, ctx, admin, room, watchers)
	select {
	case <-ctx.Done():
		t.Fatal("qabul muddati tugadi")
	case <-time.After(time.Until(cutoff)):
	}
	for i := range watchers {
		watchers[i].child.in.Close()
	}
	readers.Wait()
	reportClassroom(t, watchers, started, cutoff, sent)

	clean := 0
	for _, w := range watchers {
		if err := w.child.cmd.Wait(); err == nil {
			clean++
		}
	}
	publisher.in.Close()
	tail, err := io.ReadAll(io.LimitReader(publisher.out, 1))
	if err != nil || len(tail) != 0 {
		t.Error("nashriyotchi chiqishida ortiqcha ma'lumot")
	}
	if err := publisher.cmd.Wait(); err == nil {
		clean++
	}
	if clean != classSize+1 {
		t.Errorf("xatosiz chiqqan jarayonlar %d/%d", clean, classSize+1)
	}
	empty, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	for {
		p, err := admin.ListParticipants(empty, &livekit.ListParticipantsRequest{Room: room})
		if err == nil && len(p.Participants) == 0 {
			break
		}
		select {
		case <-empty.Done():
			t.Fatal("SFU xonasi bo'shamadi")
		case <-time.After(100 * time.Millisecond):
		}
	}
	t.Logf("stdin EOF: %d/%d jarayon xatosiz chiqdi, SFU xonasida 0 ishtirokchi", clean, classSize+1)
}

// Bitta tomoshabin avvaldan ulangan. Qolgan 29 tasi dars davomida birga kiradi.
func TestClassroomLateJoin(t *testing.T) {
	if os.Getenv("B02_TEST_CLASSROOM") != "1" || os.Getenv("B02_TEST_DIR") != "/dev/shm" ||
		os.Getenv("B02_TEST_BIN") != "/tmp/b02-media" {
		t.Skip("test-interop.sh --classroom kerak")
	}
	checkLateWatchers(t, classSize-1)
}

func checkRoster(t *testing.T, ctx context.Context, admin *lk.RoomServiceClient, room string, watchers []watcher) {
	t.Helper()
	p, err := admin.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: room})
	if err != nil {
		t.Error("SFU ro'yxati olinmadi")
		return
	}
	watchOnly := make(map[string]bool, len(watchers))
	teacher := false
	for _, peer := range p.Participants {
		perm := peer.Permission
		if perm == nil {
			continue
		}
		if peer.Identity == "teacher" {
			teacher = perm.CanPublish && !perm.CanSubscribe && len(peer.Tracks) == 1 && peer.Tracks[0].Source == livekit.TrackSource_SCREEN_SHARE
		} else {
			watchOnly[peer.Identity] = perm.CanSubscribe && !perm.CanPublish && !perm.CanPublishData && len(peer.Tracks) == 0
		}
	}
	confirmed := 0
	for i := range watchers {
		if watchOnly[watchers[i].id] {
			confirmed++
		}
	}
	t.Logf("SFU ro'yxati: nashriyotchi=%t, mustaqil faqat tomosha ruxsatlari=%d/%d", teacher, confirmed, len(watchers))
	if !teacher || confirmed != len(watchers) || len(p.Participants) != len(watchers)+1 {
		t.Error("SFU ishtirokchilari yoki ruxsatlar mos emas")
	}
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

func reportClassroom(t *testing.T, watchers []watcher, started, cutoff time.Time, sent []time.Time) {
	t.Helper()
	all := make([]int, len(sent))
	lastSend := sent[len(sent)-1]
	liveBins := make([]int, int(lastSend.Sub(sent[0])/time.Second)+1)
	var firstTimes []time.Duration
	var worstPipe time.Duration
	var total, latest int
	t.Log("ID | olingan | yetishmagan | AU indekslari | tartib xatosi | takror | noma'lum | kech | birinchi ms | kanal p95 ms")
	for i, w := range watchers {
		seen := make([]bool, len(sent))
		var deltas []time.Duration
		order, duplicate, unknown, late, last := 0, 0, 0, 0, -1
		var first time.Duration
		lastBin := -1
		for _, s := range w.samples {
			if s.at.After(cutoff) {
				late++
				continue
			}
			if s.index < 0 {
				unknown++
				continue
			}
			if s.index < last {
				order++
			}
			last = s.index
			if seen[s.index] {
				duplicate++
				continue
			}
			seen[s.index] = true
			all[s.index]++
			// Bir soniyalik umumiy oraliqlar faqat uzatish vaqtini qamraydi. Yakuniy kutish bu isbotga kirmaydi.
			if !s.at.Before(sent[0]) && !s.at.After(lastSend) {
				bin := int(s.at.Sub(sent[0]) / time.Second)
				if bin != lastBin {
					liveBins[bin]++
					lastBin = bin
				}
			}
			if len(deltas) == 0 {
				first = s.at.Sub(started)
			}
			deltas = append(deltas, s.at.Sub(sent[s.index]))
		}
		n := len(deltas)
		total += n
		firstMS, pipeMS := "—", "—"
		if n > 0 {
			pipe := p95(deltas)
			worstPipe = max(worstPipe, pipe)
			if len(firstTimes) == 0 || first > slices.Max(firstTimes) {
				latest = i
			}
			firstTimes = append(firstTimes, first)
			firstMS = strconv.FormatInt(first.Round(time.Millisecond).Milliseconds(), 10)
			pipeMS = strconv.FormatInt(pipe.Round(time.Millisecond).Milliseconds(), 10)
		}
		t.Logf("%s | %d | %d | %s | %d | %d | %d | %d | %s | %s", w.id, n, len(sent)-n, indexRanges(seen), order, duplicate, unknown, late, firstMS, pipeMS)
		if w.readErr != nil || order+duplicate+unknown != 0 {
			t.Errorf("%s oqimida kadr yoki tartib xatosi", w.id)
		}
	}
	common := make([]bool, len(sent))
	for i, n := range all {
		common[i] = n == classSize
	}
	t.Logf("urinish=%d, qabul=%d, AU=%d/%d, hammada bir xil oynada=%s", len(watchers), len(firstTimes), total, len(watchers)*len(sent), indexRanges(common))
	if len(firstTimes) > 0 {
		t.Logf("birinchi AU p95=%s, oxirgisi=%s (%s), eng katta kanal p95=%s", p95(firstTimes).Round(time.Millisecond), slices.Max(firstTimes).Round(time.Millisecond), watchers[latest].id, worstPipe.Round(time.Millisecond))
	}
	t.Logf("uzatish davomida bir soniyalik oraliqlarda noyob kadr olgan tomoshabinlar: %v", liveBins)
	if len(firstTimes) != classSize || !slices.Contains(common, true) || !slices.Contains(liveBins, classSize) {
		t.Error("30 jarayonning bitta oynada umumiy AU olishi tasdiqlanmadi")
	}
}
