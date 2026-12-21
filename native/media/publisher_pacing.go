package main

import (
	"context"
	"strings"

	lk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"golang.org/x/time/rate"
)

const (
	publishBytesPerSecond = 24_000_000 / 8
	publishBurstBytes     = publishBytesPerSecond / 200 // 5 ms lik RTP hajmi.
)

func publisherPacing(ctx context.Context) []lk.ConnectOption {
	return []lk.ConnectOption{
		lk.WithInterceptors([]interceptor.Factory{publisherPacerFactory{ctx}}),
		lk.WithIncludeDefaultInterceptors(true),
	}
}

type publisherPacerFactory struct{ ctx context.Context }

func (f publisherPacerFactory) NewInterceptor(_ string) (interceptor.Interceptor, error) {
	ctx, cancel := context.WithCancel(f.ctx)
	return &publisherPacer{ctx: ctx, cancel: cancel}, nil
}

type publisherPacer struct {
	interceptor.NoOp
	ctx    context.Context
	cancel context.CancelFunc
}

func (p *publisherPacer) BindLocalStream(info *interceptor.StreamInfo, writer interceptor.RTPWriter) interceptor.RTPWriter {
	if !strings.EqualFold(info.MimeType, webrtc.MimeTypeH264) {
		return writer
	}
	// Katta IDR bo‘laklarini shu yozuvchining o‘zida kutamiz. Keyingi kadr navbatga yig‘ilmaydi.
	limit := rate.NewLimiter(publishBytesPerSecond, publishBurstBytes)
	return interceptor.RTPWriterFunc(func(header *rtp.Header, payload []byte, attrs interceptor.Attributes) (int, error) {
		if err := limit.WaitN(p.ctx, header.MarshalSize()+len(payload)); err != nil {
			return 0, err
		}
		if err := p.ctx.Err(); err != nil {
			return 0, err
		}
		return writer.Write(header, payload, attrs)
	})
}

func (p *publisherPacer) Close() error {
	p.cancel()
	return nil
}
