package main

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync/atomic"
	"time"

	"github.com/livekit/protocol/livekit"
	lk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const idle = 20 * time.Second

func publish(ctx context.Context, r io.Reader, out io.Writer, room *lk.Room, fps int) error {
	width, height, level := 1280, 720, "1f"
	if fps == 30 {
		width, height, level = 1920, 1080, "28"
	}
	track, err := lk.NewLocalTrack(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e0" + level,
	})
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
	// C# birinchi kadrni yozishdan oldin shu yagona tasdiqni kutadi.
	if err := writeBlock(out, []byte("published")); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(idle):
		return invalid
	case <-bound:
	}
	period := time.Second / time.Duration(fps)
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
		if err = track.WriteSample(media.Sample{Data: data, Duration: period, Timestamp: time.Now()}, nil); err != nil {
			return err
		}
	}
}

// Bitta RTP vaqt belgisi — bitta AU. Uzilgan ketma-ketlikni dekoderga bermaymiz.
type assembler struct {
	packet                                     codecs.H264Packet
	next                                       uint16
	ts                                         uint32
	started, ended, broken, fragmented, synced bool
	total                                      int
	body                                       []byte
}

func (a *assembler) push(p *rtp.Packet) []byte {
	newFrame := !a.started || a.ts != p.Timestamp
	lost := a.started && (p.SequenceNumber != a.next || (newFrame && !a.ended))
	if newFrame {
		a.body = a.body[:0]
		a.total = 0
		a.broken, a.ended, a.fragmented = false, false, false
		a.packet = codecs.H264Packet{}
	}
	if lost || a.ended {
		a.broken, a.synced = true, false
	}
	a.started, a.ts, a.next, a.ended = true, p.Timestamp, p.SequenceNumber+1, p.Marker
	if a.broken {
		return nil
	}
	a.total += len(p.Payload)
	if len(p.Payload) == 0 || a.total > maxAU {
		a.broken, a.synced = true, false
		return nil
	}
	if p.Payload[0]&31 == 28 {
		if len(p.Payload) < 3 || (p.Payload[1]&0x80 != 0) == a.fragmented {
			a.broken, a.synced = true, false
			return nil
		}
		a.fragmented = p.Payload[1]&0x40 == 0
	} else if a.fragmented {
		a.broken, a.synced = true, false
		return nil
	}
	data, err := a.packet.Unmarshal(p.Payload)
	if err != nil || len(a.body)+len(data) > maxAU {
		a.broken, a.synced = true, false
		return nil
	}
	a.body = append(a.body, data...)
	if !p.Marker {
		return nil
	}
	video, key := inspectAU(a.body)
	a.synced = !a.fragmented && video && (a.synced || key)
	if !a.synced {
		return nil
	}
	return a.body
}

func receive(track *webrtc.TrackRemote, w io.Writer, progress chan<- struct{}) error {
	var a assembler
	for {
		p, _, err := track.ReadRTP()
		if err != nil {
			return err
		}
		if data := a.push(p); data != nil {
			if err = writeBlock(w, data); err != nil {
				return err
			}
			select {
			case progress <- struct{}{}:
			default:
			}
		}
	}
}

func session(ctx context.Context, h hello, in io.Reader, out io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cb := lk.NewRoomCallback()
	cb.OnDisconnected, cb.OnReconnecting = cancel, cancel
	var ready atomic.Bool
	var selected atomic.Pointer[lk.RemoteTrackPublication]
	stream := make(chan *webrtc.TrackRemote, 1)
	cb.OnTrackPublished = func(p *lk.RemoteTrackPublication, _ *lk.RemoteParticipant) {
		if ready.Load() && p.Kind() == lk.TrackKindVideo && p.Source() == livekit.TrackSource_SCREEN_SHARE &&
			strings.EqualFold(p.MimeType(), webrtc.MimeTypeH264) && selected.CompareAndSwap(nil, p) {
			if err := p.SetSubscribed(true); err != nil {
				cancel()
			}
		}
	}
	cb.OnTrackSubscribed = func(t *webrtc.TrackRemote, p *lk.RemoteTrackPublication, _ *lk.RemoteParticipant) {
		if p != selected.Load() || !strings.EqualFold(t.Codec().MimeType, webrtc.MimeTypeH264) {
			cancel()
			return
		}
		select {
		case stream <- t:
		default:
			cancel()
		}
	}
	cb.OnTrackUnsubscribed = func(_ *webrtc.TrackRemote, p *lk.RemoteTrackPublication, _ *lk.RemoteParticipant) {
		if p == selected.Load() {
			cancel()
		}
	}
	if h.Role == "watch" {
		go func() { var b [1]byte; in.Read(b[:]); cancel() }()
	}
	room := lk.NewRoom(cb)
	if err := room.JoinWithContextAndToken(ctx, h.URL, h.Token, lk.WithAutoSubscribe(false), lk.WithDisableRegionDiscovery(), lk.WithConnectTimeout(10*time.Second)); err != nil {
		return errors.New("LiveKit ulanishi rad etildi")
	}
	defer room.Disconnect()
	if ctx.Err() != nil || room.Name() != h.Room {
		return invalid
	}
	done := make(chan error, 1)
	if h.Role == "publish" {
		go func() { done <- publish(ctx, in, out, room, h.FPS) }()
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
	var incoming <-chan *webrtc.TrackRemote = stream
	timer := time.NewTimer(idle)
	defer timer.Stop()
	for {
		select {
		case t := <-incoming:
			go func() { done <- receive(t, out, progress) }()
			incoming = nil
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
