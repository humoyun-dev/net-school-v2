package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/rtp"
)

func TestScope(t *testing.T) {
	room := uuid.NewString()
	h := hello{Origin: "https://hub.test:8443", URL: "wss://hub.test:8443", Room: room, Role: "watch", FPS: 15}
	h.Token = testToken(t, "sinov-uchun-"+uuid.NewString(), "watch", room)
	now := time.Now()
	if !h.valid(now) || h.valid(now.Add(2*time.Minute)) || h.valid(now.Add(-time.Hour)) {
		t.Fatal("token muddati")
	}
	for _, change := range []func(*hello){
		func(v *hello) { v.URL = "ws://hub.test:8443" },
		func(v *hello) { v.URL += "/rtc" },
		func(v *hello) { v.URL = "wss://other.test:8443" },
		func(v *hello) { v.Origin += "?token=x" },
		func(v *hello) { v.Origin = "https://u@hub.test"; v.URL = "wss://u@hub.test" },
		func(v *hello) { v.FPS = 60 },
		func(v *hello) { v.Room = uuid.NewString() },
		func(v *hello) { v.Role = "publish" },
	} {
		v := h
		change(&v)
		if v.valid(now) {
			t.Fatal("mos bo‘lmagan parametr qabul qilindi")
		}
	}
}

func TestBlocks(t *testing.T) {
	var buf bytes.Buffer
	for _, n := range []int{1, maxAU} {
		data := bytes.Repeat([]byte{0xa5}, n)
		if err := writeBlock(&buf, data); err != nil {
			t.Fatal(err)
		}
		got, err := readBlock(&buf, maxAU)
		if err != nil || !bytes.Equal(got, data) {
			t.Fatal("kanal bloki buzildi", n)
		}
	}
	for _, p := range [][]byte{{0, 0, 0, 0}, binary.BigEndian.AppendUint32(nil, maxAU+1), {0, 0, 0, 1}, {0, 0}} {
		if _, err := readBlock(bytes.NewReader(p), maxAU); err == nil || errors.Is(err, io.EOF) {
			t.Fatal("noto‘liq yoki katta blok qabul qilindi")
		}
	}
}

func TestLostFragment(t *testing.T) {
	var a assembler
	push := func(seq uint16, ts uint32, end bool, payload ...byte) bool {
		return a.push(&rtp.Packet{Header: rtp.Header{SequenceNumber: seq, Timestamp: ts, Marker: end}, Payload: payload}) != nil
	}
	key := []byte{24, 0, 2, 0x67, 1, 0, 2, 0x68, 1, 0, 2, 0x65, 1}
	if !push(1, 10, true, key...) || !push(2, 11, true, 0x41, 1) {
		t.Fatal("boshlang‘ich kadrlar")
	}
	if push(3, 12, false, 0x7c, 0x81, 1) || push(5, 12, true, 0x7c, 0x41, 1) || push(6, 13, true, 0x41, 2) {
		t.Fatal("yo‘qolgan bo‘lakdan keyingi kadr")
	}
	if !push(7, 14, true, key...) {
		t.Fatal("IDR dan tiklanish")
	}
	if push(8, 15, true, make([]byte, maxAU+1)...) {
		t.Fatal("katta RTP birligi")
	}
}
