package main

import (
	"bytes"
	"testing"

	"github.com/pion/rtp"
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
