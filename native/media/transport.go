package main

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/livekit/protocol/livekit"
	lk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const idle = 20 * time.Second

var unsupportedCodec = errors.New("ekran treki H.264 emas")

func publish(ctx context.Context, r io.Reader, out io.Writer, room *lk.Room, h hello, onAir *atomic.Bool, done chan<- error) error {
	width, height, level := 1280, 720, "1f"
	if h.FPS == 30 {
		width, height, level = 1920, 1080, "28"
	}
	var track *lk.LocalTrack
	var requests keyframeRequests
	var opts []lk.LocalTrackOptions
	if h.KeyframeFeedback {
		requests = make(keyframeRequests, 1)
		opts = append(opts, lk.WithRTCPHandler(func(p rtcp.Packet) {
			requests.onRTCP(uint32(track.SSRC()), p)
		}))
	}
	track, err := lk.NewLocalTrack(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e0" + level,
	}, opts...)
	if err != nil {
		return err
	}
	defer track.Close()
	bound := make(chan struct{}, 1)
	track.OnBind(func() {
		select {
		case bound <- struct{}{}:
		default:
		}
	})
	if _, err = room.LocalParticipant.PublishTrack(track, &lk.TrackPublicationOptions{Name: "screen", Source: livekit.TrackSource_SCREEN_SHARE, VideoWidth: width, VideoHeight: height}); err != nil {
		return err
	}
	onAir.Store(true)
	// Birinchi blok doim tasdiq. Erta RTCP so‘rovi undan keyingina kanalga yoziladi.
	if err := writeBlock(out, []byte("published")); err != nil {
		return err
	}
	if requests != nil {
		writerCtx, stop := context.WithCancel(ctx)
		defer stop()
		go func() {
			if err := requests.write(writerCtx, out); err != nil && writerCtx.Err() == nil {
				done <- err
			}
		}()
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(idle):
		return invalid
	case <-bound:
	}
	period := time.Second / time.Duration(h.FPS)
	ticks := time.NewTicker(period)
	defer ticks.Stop()
	first := true
	for {
		data, err := readBlock(r, maxAU)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		video, key := inspectAU(data)
		if !video || (first && !key) {
			return invalid
		}
		first = false
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticks.C:
		}
		// Qayta ulanish paytida eski ulanishning yozuvchisi xato qaytaradi: kadr tashlanadi. Haqiqiy uzilishni OnDisconnected aytadi.
		_ = track.WriteSample(media.Sample{Data: data, Duration: period, Timestamp: time.Now()}, nil)
	}
}

// Bitta RTP vaqt belgisi — bitta AU. Uzilgan ketma-ketlikni dekoderga bermaymiz.
type assembler struct {
	packet                         codecs.H264Packet
	next                           uint16
	ts                             uint32
	started, ended, broken, synced bool
	fuHeader                       byte
	fuSize                         int
	body                           []byte
}

func (a *assembler) push(p *rtp.Packet) []byte {
	newFrame := !a.started || a.ts != p.Timestamp
	lost := a.started && p.SequenceNumber != a.next
	if newFrame {
		// Marker yo‘qligi avvalgi AUni bekor qiladi. Yangi AU to‘liq IDR bo‘lsa, sinxronlik tiklanadi.
		if a.started && !a.ended {
			a.synced = false
		}
		a.body = a.body[:0]
		a.broken, a.ended, a.fuHeader = false, false, 0
		a.packet = codecs.H264Packet{}
	}
	if lost || a.ended {
		a.broken, a.synced = true, false
	}
	a.started, a.ts, a.next, a.ended = true, p.Timestamp, p.SequenceNumber+1, p.Marker
	if a.broken {
		return nil
	}
	if len(p.Payload) == 0 || len(p.Payload) > maxAU {
		a.broken, a.synced = true, false
		return nil
	}
	if p.Payload[0]&31 == 28 {
		if !a.acceptFragment(p.Payload) {
			a.broken, a.synced = true, false
			return nil
		}
	} else if a.fuHeader != 0 || len(p.Payload) > maxAU-len(a.body) {
		a.broken, a.synced = true, false
		return nil
	}
	data, err := a.packet.Unmarshal(p.Payload)
	if err != nil || len(data) > maxAU-len(a.body) || (len(data) == 0 && a.fuHeader == 0) {
		a.broken, a.synced = true, false
		return nil
	}
	a.body = append(a.body, data...)
	if !p.Marker {
		return nil
	}
	video, key := inspectAU(a.body)
	a.synced = a.fuHeader == 0 && video && (a.synced || key)
	if !a.synced {
		return nil
	}
	return a.body
}

// Bitta FU-A ichida NAL sarlavhasi bir xil bo‘lishi va ikki uchi alohida kelishi kerak.
func (a *assembler) acceptFragment(payload []byte) bool {
	if len(payload) < 3 || payload[0]&0x80 != 0 {
		return false
	}
	nalType := payload[1] & 31
	if nalType == 0 || nalType >= 24 {
		return false
	}
	header := payload[0]&0x60 | nalType
	start, end := payload[1]&0x80 != 0, payload[1]&0x40 != 0
	if start {
		if end || a.fuHeader != 0 {
			return false
		}
		a.fuHeader = header
		a.fuSize = 5 // Annex B prefiksi (4 bayt) va tiklangan NAL sarlavhasi.
	} else if a.fuHeader != header {
		return false
	}
	if end {
		a.fuHeader = 0
	}
	// Pion oxirgi bo‘lak kelguncha NALni yig‘adi. Har RTP bo‘lagining ikki sarlavha bayti kanaldagi kadrga kirmaydi.
	a.fuSize += len(payload) - 2
	return a.fuSize <= maxAU-len(a.body)
}

type subscribedTrack struct {
	track *webrtc.TrackRemote
	peer  *lk.RemoteParticipant
}

// Trek yopilishi (qayta ulanish, qayta nashr) nil qaytaradi: sessiyani faqat yozuv xatosi tugatadi.
func receive(src subscribedTrack, write func([]byte) error, progress chan<- struct{}) error {
	var a assembler
	var nextPLI time.Time
	for {
		p, _, err := src.track.ReadRTP()
		if err != nil {
			return nil
		}
		if data := a.push(p); data != nil {
			if err = write(data); err != nil {
				return err
			}
			select {
			case progress <- struct{}{}:
			default:
			}
		} else if p.Marker && !a.synced && !time.Now().Before(nextPLI) {
			// Dastlabki IDR kechikkan yoki bo‘laklari yo‘qolgan bo‘lsa, oddiy GOPni kutib qolmaymiz.
			nextPLI = time.Now().Add(time.Second)
			src.peer.WritePLI(src.track.SSRC())
		}
	}
}

// Boshqa kodekdagi trek hech qachon ochilmaydi: jimlik muddatini kutmaymiz, ota jarayon sababni chiqish kodidan biladi.
func requireH264(mime string, done chan<- error) bool {
	if strings.EqualFold(mime, webrtc.MimeTypeH264) {
		return true
	}
	select {
	case done <- unsupportedCodec:
	default:
	}
	return false
}

func session(ctx context.Context, h hello, in io.Reader, out io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	cb := lk.NewRoomCallback()
	// Qisqa uzilishda SDK o'zi qayta ulanadi (ADR 0020): sessiya faqat ulanish butunlay yo'qolganda tugaydi.
	cb.OnDisconnected = cancel
	var ready atomic.Bool
	var selected atomic.Pointer[lk.RemoteTrackPublication]
	stream := make(chan subscribedTrack, 1)
	// Nashrda media o‘quvchisi va boshqaruv yozuvchisi bir-birini kutmasdan tugashi mumkin.
	done := make(chan error, 2)
	cb.OnTrackPublished = func(p *lk.RemoteTrackPublication, _ *lk.RemoteParticipant) {
		if !ready.Load() || p.Kind() != lk.TrackKindVideo || p.Source() != livekit.TrackSource_SCREEN_SHARE {
			return
		}
		if !requireH264(p.MimeType(), done) {
			return
		}
		// Xonada bitta nashriyotchi: eng yangi nashr eskisining o'rnini oladi (u yoki biz qayta ulanganda).
		selected.Store(p)
		if err := p.SetSubscribed(true); err != nil {
			cancel()
		}
	}
	cb.OnTrackSubscribed = func(t *webrtc.TrackRemote, p *lk.RemoteTrackPublication, peer *lk.RemoteParticipant) {
		if p != selected.Load() {
			return // almashtirilgan eski nashr
		}
		if !requireH264(t.Codec().MimeType, done) {
			return
		}
		select {
		case stream <- subscribedTrack{t, peer}:
		case <-ctx.Done():
		}
	}
	if h.Role == "watch" {
		go func() { var b [1]byte; in.Read(b[:]); cancel() }()
	}
	var room *lk.Room
	var onAir atomic.Bool
	cb.OnReconnected = func() {
		// SDK trekni qayta nashr qila olmagan bo'lsa jim qolmaymiz: ota jarayon yangi ko'rsatuv boshlaydi.
		if onAir.Load() && len(room.LocalParticipant.TrackPublications()) == 0 {
			cancel()
		}
	}
	room = lk.NewRoom(cb)
	opts := []lk.ConnectOption{lk.WithAutoSubscribe(false), lk.WithDisableRegionDiscovery(), lk.WithConnectTimeout(10 * time.Second)}
	if h.Role == "publish" {
		opts = append(opts, publisherPacing(ctx)...)
	}
	if err := room.JoinWithContextAndToken(ctx, h.URL, h.Token, opts...); err != nil {
		cancel()
		return errors.New("LiveKit ulanishi rad etildi")
	}
	defer room.Disconnect()
	defer cancel()
	if ctx.Err() != nil || room.Name() != h.Room {
		return invalid
	}
	if h.Role == "publish" {
		go func() { done <- publish(ctx, in, out, room, h, &onAir, done) }()
		select {
		case err := <-done:
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ready.Store(true)
	for _, peer := range room.GetRemoteParticipants() {
		for _, pub := range peer.TrackPublications() {
			cb.OnTrackPublished(pub.(*lk.RemoteTrackPublication), peer)
		}
	}
	progress := make(chan struct{}, 1)
	// Faqat eng yangi trek stdout'ga yozadi: eskisining o'qilishi hali tugamagan bo'lishi mumkin.
	var latest atomic.Pointer[webrtc.TrackRemote]
	var writing sync.Mutex
	timer := time.NewTimer(idle)
	defer timer.Stop()
	for {
		select {
		case t := <-stream:
			latest.Store(t.track)
			write := func(data []byte) error {
				writing.Lock()
				defer writing.Unlock()
				if latest.Load() != t.track {
					return nil
				}
				return writeBlock(out, data)
			}
			go func() {
				if err := receive(t, write, progress); err != nil {
					select {
					case done <- err:
					default:
					}
				}
			}()
		case <-progress:
			timer.Reset(idle)
		case <-timer.C:
			return errors.New("video muddati tugadi")
		case err := <-done:
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
