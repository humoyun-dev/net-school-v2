package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
	"github.com/pion/rtcp"
)

func TestKeyframeNegotiation(t *testing.T) {
	room := uuid.NewString()
	for _, role := range []string{"watch", "publish"} {
		h := hello{Origin: "https://hub.test", URL: "wss://hub.test", Room: room, Role: role, FPS: 15,
			Token: testToken(t, "sinov-"+uuid.NewString(), role, room)}
		legacy, err := json.Marshal(h)
		if err != nil || bytes.Contains(legacy, []byte("keyframeFeedback")) {
			t.Fatal("eski hello shakli o‘zgardi")
		}
		for _, option := range []string{"", "true", "false", "null", "1", `"true"`} {
			data := bytes.Clone(legacy)
			if option != "" {
				data = append(data[:len(data)-1], `,"keyframeFeedback":`+option+"}"...)
			}
			var parsed hello
			valid := decode(data, &parsed) && parsed.valid(time.Now())
			enabled := role == "publish" && option == "true"
			if valid != (option == "" || enabled) || (valid && bool(parsed.KeyframeFeedback) != enabled) {
				t.Fatalf("noto‘g‘ri kelishuv: role=%s, qiymat=%q", role, option)
			}
		}
	}
}

func TestKeyframeRTCP(t *testing.T) {
	const screen = 19
	q := make(keyframeRequests, 1)
	for _, p := range []rtcp.Packet{
		&rtcp.ReceiverReport{SSRC: screen}, &rtcp.TransportLayerNack{MediaSSRC: screen},
		&rtcp.PictureLossIndication{SenderSSRC: screen, MediaSSRC: screen + 1},
		&rtcp.FullIntraRequest{MediaSSRC: screen, FIR: []rtcp.FIREntry{{SSRC: screen + 1}}},
	} {
		q.onRTCP(screen, p)
	}
	q.onRTCP(0, &rtcp.PictureLossIndication{})
	if len(q) != 0 {
		t.Fatal("begona RTCP ekran uchun so‘rov yaratdi")
	}
	for _, p := range []rtcp.Packet{
		&rtcp.PictureLossIndication{MediaSSRC: screen},
		&rtcp.FullIntraRequest{FIR: []rtcp.FIREntry{{SSRC: screen + 1}, {SSRC: screen}}},
	} {
		for range 100 {
			q.onRTCP(screen, p)
		}
		if len(q) != 1 {
			t.Fatal("PLI/FIR navbatga olinmadi")
		}
		<-q
	}
}

type observedWrites chan string

func (w observedWrites) Write(p []byte) (int, error) {
	w <- string(p)
	return len(p), nil
}

func TestKeyframePipe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		q := make(keyframeRequests, 1)
		out := make(observedWrites, 16)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go func() { _ = q.write(ctx, out) }()
		expectBlock := func() {
			t.Helper()
			synctest.Wait()
			var block string
			for len(out) > 0 {
				block += <-out
			}
			if block != "\x00\x00\x00\x08keyframe" {
				t.Fatalf("keyframe bloki mos emas: %q", block)
			}
		}
		q.request()
		expectBlock()
		for range 100 {
			q.request()
		}
		time.Sleep(keyframeInterval - time.Nanosecond)
		synctest.Wait()
		if len(out) != 0 {
			t.Fatal("ikkinchi so‘rov juda erta yozildi")
		}
		time.Sleep(time.Nanosecond)
		expectBlock()
		time.Sleep(10 * keyframeInterval)
		synctest.Wait()
		if len(out) != 0 {
			t.Fatal("RTCP kelmaganida yana so‘rov yozildi")
		}
	})
}

func TestKeyframeBlockedPipe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r, w := io.Pipe()
		defer r.Close()
		ctx, cancel := context.WithCancel(t.Context())
		q := make(keyframeRequests, 1)
		done := make(chan error, 1)
		go func() { done <- q.write(ctx, w) }()
		q.request()
		synctest.Wait()
		for range 100 {
			q.request()
		}
		cancel()
		if err := <-done; !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("to‘silgan kanal yopilmadi: %v", err)
		}
	})
}
