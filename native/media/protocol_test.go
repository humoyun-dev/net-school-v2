package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/auth"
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
	moved := h
	moved.Address = "10.0.0.7"
	if !moved.valid(now) {
		t.Fatal("topilgan IP rad etildi")
	}
	for _, change := range []func(*hello){
		func(v *hello) { v.URL = "ws://hub.test:8443" },
		func(v *hello) { v.URL += "/rtc" },
		func(v *hello) { v.URL = "wss://other.test:8443" },
		func(v *hello) { v.Origin += "?token=x" },
		func(v *hello) { v.Origin = "https://u@hub.test"; v.URL = "wss://u@hub.test" },
		func(v *hello) { v.FPS = 60 },
		func(v *hello) { v.Address = "hub.test" },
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

// Kompyuter soati hubdan orqada: hub bergan 600 s token `clockOffsetMs` bilan o‘tadi, muddat chegarasi esa o‘zgarmaydi.
func TestClockSkew(t *testing.T) {
	room := uuid.NewString()
	token := func(ttl time.Duration) string {
		v := auth.VideoGrant{Room: room, RoomJoin: true}
		v.SetCanPublish(false)
		v.SetCanSubscribe(true)
		v.SetCanPublishData(false)
		s, err := auth.NewAccessToken("b02test", "sinov-uchun-"+uuid.NewString()).SetIdentity("watch").SetValidFor(ttl).SetVideoGrant(&v).ToJWT()
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	read := func(token string, offset time.Duration) hello {
		block := map[string]any{"origin": "https://hub.test", "url": "wss://hub.test", "room": room, "role": "watch", "fps": 15, "token": token}
		if offset != 0 {
			block["clockOffsetMs"] = offset.Milliseconds()
		}
		data, _ := json.Marshal(block)
		var h hello
		if !decode(data, &h) {
			t.Fatal("birinchi blok o‘qilmadi")
		}
		return h
	}
	// Tokenlar `hub` vaqtidan oldin yaratiladi: sekin mashinada ham `hub` berilgan vaqtdan orqada qolmaydi.
	full, long := token(10*time.Minute), token(11*time.Minute)
	hub := time.Now()
	for _, behind := range []time.Duration{0, time.Second, 5 * time.Second, 5 * time.Minute} {
		local := hub.Add(-behind)
		// C# xizmati kabi: soniyaga kesilgan `Date` minus mahalliy soat, ustiga 1 s.
		offset := hub.Truncate(time.Second).Sub(local) + time.Second
		h := read(full, offset)
		if !h.valid(local) {
			t.Fatal("orqada qolgan soat bilan token rad etildi", behind)
		}
		late := read(long, offset)
		if late.valid(local) {
			t.Fatal("10 daqiqadan uzun token qabul qilindi", behind)
		}
		h = read(full, 0)
		if behind >= 5*time.Second && h.valid(local) {
			t.Fatal("tuzatishsiz chegara bo‘shashgan", behind)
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

func TestRequireH264(t *testing.T) {
	done := make(chan error, 1)
	if !requireH264("video/h264", done) || len(done) != 0 {
		t.Fatal("H.264 trek rad etildi")
	}
	// Ikkinchi xabar o'quvchisi band kanalda to'xtab qolmaydi.
	if requireH264("video/VP8", done) || requireH264("video/VP8", done) || <-done != unsupportedCodec {
		t.Fatal("H.264 bo‘lmagan trek sababi yetmadi")
	}
}
