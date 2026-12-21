package main

import (
	"bytes"
	"testing"

	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
)

func TestAssemblerMarkerBoundary(t *testing.T) {
	// Parametrlar STAP-A paketida, IDR esa ikkita FU-A paketida keladi.
	params := []byte{24, 0, 2, 0x67, 1, 0, 2, 0x68, 2}
	key := append(bytes.Clone(params), 0, 3, 0x65, 3, 4)
	pred := []byte{0x41, 9}
	first := []byte{0x7c, 0x85, 3}
	last := []byte{0x7c, 0x45, 4}
	type packet struct {
		seq     uint16
		ts      uint32
		marker  bool
		payload []byte
	}
	for _, tc := range []struct {
		name    string
		packets []packet
		wantIDR bool
	}{
		{"yangi to‘liq IDR", []packet{{3, 12, false, params}, {4, 12, false, first}, {5, 12, true, last}}, true},
		{"yangi P", []packet{{3, 12, true, pred}}, false},
		{"parametrsiz IDR", []packet{{3, 12, true, []byte{0x65, 3, 4}}}, false},
		{"chegarada paket yo‘q", []packet{{4, 12, true, key}}, false},
		{"IDR ichida paket yo‘q", []packet{{3, 12, false, params}, {5, 12, true, key}}, false},
		{"FU boshi yo‘q", []packet{{3, 12, false, params}, {4, 12, true, last}}, false},
		{"FU oxiri yo‘q", []packet{{3, 12, false, params}, {4, 12, true, first}}, false},
		{"FU turi o‘zgardi", []packet{{3, 12, false, params}, {4, 12, false, []byte{0x7c, 0x81, 3}}, {5, 12, true, last}}, false},
		{"FU bir paketda boshlandi va tugadi", []packet{{3, 12, false, params}, {4, 12, true, []byte{0x7c, 0xc5, 3, 4}}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var a assembler
			push := func(p packet) []byte {
				return a.push(&rtp.Packet{Header: rtp.Header{SequenceNumber: p.seq, Timestamp: p.ts, Marker: p.marker}, Payload: p.payload})
			}
			want := bytes.Clone(push(packet{1, 10, true, key}))
			if len(want) == 0 || push(packet{2, 11, false, []byte{0x7c, 0x81, 9}}) != nil {
				t.Fatal("dastlabki IDR yoki ochiq FU")
			}
			for i, p := range tc.packets {
				got := push(p)
				if tc.wantIDR && i == len(tc.packets)-1 {
					if !bytes.Equal(got, want) {
						t.Fatal("yangi to‘liq IDR buzildi")
					}
				} else if got != nil {
					t.Fatal("noto‘liq yoki sinxronlanmagan AU chiqarildi")
				}
			}
			seq := tc.packets[len(tc.packets)-1].seq
			if (push(packet{seq + 1, 13, true, pred}) != nil) != tc.wantIDR {
				t.Fatal("keyingi P kadr holati")
			}
			if !bytes.Equal(push(packet{seq + 2, 14, true, key}), want) {
				t.Fatal("keyingi to‘liq IDR buzildi")
			}
		})
	}
}

// FFmpeg/libx264 kodlagan 32×32 kulrang tasvirning SPS, PPS, IDR va keyingi P
// kadri. Pion chiqaradigan Annex B shaklida har bir NAL prefiksi to‘rt bayt.
func TestAssemblerAnnexBSize(t *testing.T) {
	start := []byte{0, 0, 0, 1}
	params := append(bytes.Clone(start), 0x67, 0x42, 0xc0, 0x0a, 0xd9, 0x09, 0x6c, 0x04, 0x40, 0x00, 0x00, 0x03, 0x00, 0x40, 0x00, 0x00, 0x07, 0xa3, 0xc4, 0x89, 0x92)
	params = append(params, start...)
	params = append(params, 0x68, 0xcb, 0x83, 0xcb, 0x20)
	idr := append(bytes.Clone(start), 0x65, 0x88, 0x84, 0x04, 0xbc, 0x98, 0xa0, 0x00, 0x20, 0x2f, 0x27, 0x5d, 0x78)
	pred := append(bytes.Clone(start), 0x41, 0x9a, 0x38, 0x0a, 0x79, 0x60)
	key := bytes.Join([][]byte{params, idr}, nil)
	const limit = 2 * 1024 * 1024

	for _, tc := range []struct {
		name  string
		bytes int
		key   bool
	}{
		{"ordinary", 16 * 1024, false},
		{"exact-limit", limit, false},
		{"exact-limit-after-SPS-PPS", limit, true},
		{"over-limit-and-recovery", limit + 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var a assembler
			var pack codecs.H264Payloader
			var seq uint16
			var ts uint32
			push := func(au []byte) []byte {
				t.Helper()
				ts += 6000
				payloads := pack.Payload(1200, au)
				if len(payloads) == 0 {
					t.Fatal("payloader paket bermadi")
				}
				var got []byte
				for i, payload := range payloads {
					seq++
					last := i == len(payloads)-1
					got = a.push(&rtp.Packet{Header: rtp.Header{SequenceNumber: seq, Timestamp: ts, Marker: last}, Payload: payload})
					if !last && got != nil {
						t.Fatal("marker kelishidan oldin AU chiqarildi")
					}
				}
				return got
			}
			if !bytes.Equal(push(key), key) {
				t.Fatal("boshlang‘ich IDR buzildi")
			}
			var prefix []byte
			frame := pred
			if tc.key {
				prefix, frame = params, idr
			}
			sei := sizedUserDataSEI(t, tc.bytes-len(prefix)-len(frame))
			au := bytes.Join([][]byte{prefix, sei, frame}, nil)
			got := push(au)
			if tc.bytes <= limit {
				if !bytes.Equal(got, au) {
					t.Fatalf("Annex B: kutilgan %d bayt, olingan %d", len(au), len(got))
				}
				return
			}
			if got != nil || push(pred) != nil {
				t.Fatal("limitdan katta AU yoki undan keyingi P kadr chiqarildi")
			}
			if !bytes.Equal(push(key), key) || !bytes.Equal(push(pred), pred) {
				t.Fatal("to‘liq IDR dan keyin oqim tiklanmadi")
			}
		})
	}
}

// user_data_unregistered SEI: 16 bayt UUID, so‘ng sintetik ma’lumot. AUD va
// filler NAL RTP ga kirmaydi; SEI esa payloader orqali baytma-bayt saqlanadi.
func sizedUserDataSEI(t *testing.T, size int) []byte {
	t.Helper()
	n := size - 8 // prefiks, NAL turi, xabar turi, oxirgi uzunlik bayti va rbsp_trailing_bits
	n -= n / 256  // har 255 ma’lumot baytiga bitta qo‘shimcha uzunlik bayti
	sei := []byte{0, 0, 0, 1, 6, 5}
	sei = append(sei, bytes.Repeat([]byte{255}, n/255)...)
	sei = append(sei, byte(n%255))
	sei = append(sei, "NetSchool-AU-v01"...)
	for i := 16; i < n; i++ {
		sei = append(sei, byte(1+i%251))
	}
	sei = append(sei, 0x80)
	if len(sei) != size {
		t.Fatalf("SEI o‘lchami %d, kutilgan %d", len(sei), size)
	}
	return sei
}
