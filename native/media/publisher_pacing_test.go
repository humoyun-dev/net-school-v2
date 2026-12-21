package main

import (
	"context"
	"errors"
	"io"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
)

func bindTestPublisher(t *testing.T, ctx context.Context, sink interceptor.RTPWriterFunc) (interceptor.Interceptor, interceptor.RTPWriter) {
	t.Helper()
	pc, err := (publisherPacerFactory{ctx}).NewInterceptor("sinov")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	return pc, pc.BindLocalStream(&interceptor.StreamInfo{MimeType: "video/H264"}, sink)
}

func TestPublisherPacing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// 1 250 baytli RTP paketlar. Birinchi 12 tasi darhol, qolgani 24 Mbit/s bilan chiqadi.
		const packetSize = 1250
		header := &rtp.Header{Version: 2, SSRC: 7, Timestamp: 90000}
		payload := make([]byte, packetSize-header.MarshalSize())
		attrs := interceptor.Attributes{"sinov": true}
		sequence := 0
		_, writer := bindTestPublisher(t, t.Context(), func(h *rtp.Header, b []byte, a interceptor.Attributes) (int, error) {
			if h != header || h.SequenceNumber != uint16(sequence) || &b[0] != &payload[0] || a["sinov"] != true {
				t.Fatal("RTP paketi yoki yozish tartibi o‘zgardi")
			}
			sequence++
			return packetSize, nil
		})
		for _, count := range []int{3, 1650} {
			start := time.Now()
			for n := 1; n <= count; n++ {
				header.SequenceNumber = uint16(sequence)
				header.Marker = n == count
				if written, err := writer.Write(header, payload, attrs); err != nil || written != packetSize {
					t.Fatalf("RTP yozuvi: %d, %v", written, err)
				}
				want := time.Second * time.Duration(max(0, n*packetSize-15_000)) / 3_000_000
				if delta := time.Since(start) - want; delta < -time.Microsecond || delta > time.Microsecond {
					t.Fatalf("%d-paketning vaqti %v ga farq qildi", n, delta)
				}
			}
			header.Timestamp += 6000
			time.Sleep(time.Second)
		}
		if sequence != 1653 {
			t.Fatalf("yozilgan paketlar: %d", sequence)
		}
	})
}

func TestPublisherPacingStop(t *testing.T) {
	for _, stop := range []string{"session", "peer"} {
		t.Run(stop, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				writes := 0
				pc, writer := bindTestPublisher(t, ctx, func(*rtp.Header, []byte, interceptor.Attributes) (int, error) {
					writes++
					return 1250, nil
				})
				header := &rtp.Header{Version: 2}
				packet := make([]byte, 1250-header.MarshalSize())
				done := make(chan error, 1)
				start := time.Now()
				go func() {
					for range 30 {
						if _, err := writer.Write(header, packet, nil); err != nil {
							done <- err
							return
						}
					}
					done <- nil
				}()
				synctest.Wait()
				if writes != 12 {
					t.Fatalf("kutishdan oldingi paketlar: %d", writes)
				}
				if stop == "session" {
					cancel()
				} else {
					pc.Close()
				}
				if err := <-done; !errors.Is(err, context.Canceled) || time.Since(start) != 0 {
					t.Fatalf("kutish darhol bekor qilinmadi: %v", err)
				}
				time.Sleep(time.Second)
				if _, err := writer.Write(header, packet, nil); !errors.Is(err, context.Canceled) || writes != 12 {
					t.Fatalf("to‘xtagandan keyingi yozuv: %d, %v", writes, err)
				}
			})
		})
	}
}

func TestPublisherPacingWriteError(t *testing.T) {
	_, writer := bindTestPublisher(t, t.Context(), func(*rtp.Header, []byte, interceptor.Attributes) (int, error) {
		return 3, io.ErrClosedPipe
	})
	if n, err := writer.Write(&rtp.Header{Version: 2}, []byte{1, 2, 3}, nil); n != 3 || err != io.ErrClosedPipe {
		t.Fatalf("transport javobi o‘zgardi: %d, %v", n, err)
	}
}
