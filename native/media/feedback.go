package main

import (
	"context"
	"io"
	"time"

	"github.com/pion/rtcp"
)

const keyframeInterval = 250 * time.Millisecond

// Kanalda ko‘pi bilan bitta so‘rov turadi. RTCP o‘quvchisi ota jarayonni kutmaydi.
type keyframeRequests chan struct{}

func (q keyframeRequests) onRTCP(ssrc uint32, packet rtcp.Packet) {
	if ssrc == 0 {
		return
	}
	switch p := packet.(type) {
	case *rtcp.PictureLossIndication:
		if p.MediaSSRC == ssrc {
			q.request()
		}
	case *rtcp.FullIntraRequest:
		for _, entry := range p.FIR {
			if entry.SSRC == ssrc {
				q.request()
				return
			}
		}
	}
}

func (q keyframeRequests) request() {
	select {
	case q <- struct{}{}:
	default:
	}
}

func (q keyframeRequests) write(ctx context.Context, out io.Writer) error {
	// Bu sessiya stdout'ni yakka ishlatadi. Ota jarayon o‘qimasa ham yopilish yozuvchini uyg‘otadi.
	if pipe, ok := out.(io.WriteCloser); ok {
		stop := context.AfterFunc(ctx, func() { _ = pipe.Close() })
		defer stop()
	}
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-q:
		}
		if ctx.Err() != nil {
			return nil
		}
		if err := writeBlock(out, []byte("keyframe")); err != nil {
			return err
		}
		// Shu oraliqdagi so‘rovlar bitta bo‘ladi. Yangi RTCP kelmasa, boshqa blok yozilmaydi.
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(keyframeInterval):
		}
	}
}
