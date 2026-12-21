package thumbnails

import (
	"bytes"
	"sync/atomic"
	"testing"
	"time"
)

func jpeg(tag byte, size int) []byte {
	b := bytes.Repeat([]byte{tag}, size)
	copy(b, []byte{0xff, 0xd8, 0xff})
	return b
}

func TestStore(t *testing.T) {
	now := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	s := &Store{Now: func() time.Time { return now }}
	var heard atomic.Int32
	off := s.OnFrame(func(device, lesson string) { heard.Add(1) })

	if s.Put("d", "l", []byte("not a jpeg")) != NotJPEG || s.Put("d", "l", []byte{0xff, 0xd8}) != NotJPEG {
		t.Fatal("JPEG SOI tekshirilmadi")
	}
	if s.Put("d", "l", jpeg(1, 16)) != Stored {
		t.Fatal("birinchi kadr saqlanmadi")
	}
	now = now.Add(399 * time.Millisecond)
	if s.Put("d", "l", jpeg(2, 16)) != TooFast {
		t.Fatal("400 ms dan tez kadr tashlanmadi")
	}
	// Boshqa doira (dars tashqarisi) tezlik chegarasiga tushmaydi, seq davom etadi.
	if s.Put("d", "", jpeg(3, 16)) != Stored {
		t.Fatal("boshqa doiradagi kadr saqlanmadi")
	}
	if f, ok := s.Latest("d", "l", false); ok {
		t.Fatalf("dars so‘rovi dars tashqarisidagi kadrni oldi: %v", f)
	}
	if f, ok := s.Latest("d", "", true); !ok || f.Seq != 2 || f.JPEG[3] != 3 {
		t.Fatalf("any doirasi: %v %v", f, ok)
	}
	now = now.Add(400 * time.Millisecond)
	if s.Put("d", "", jpeg(4, 16)) != Stored {
		t.Fatal("400 ms dan keyingi kadr saqlanmadi")
	}
	if heard.Load() != 3 {
		t.Fatalf("xabarlar: %d", heard.Load())
	}
	off()
	now = now.Add(10 * time.Second) // TTL chegarasi (>) hali o‘tmagan
	if _, ok := s.Latest("d", "", true); !ok {
		t.Fatal("TTL chegarasida kadr yo‘qoldi")
	}
	now = now.Add(time.Millisecond)
	if _, ok := s.Latest("d", "", true); ok {
		t.Fatal("eskirgan kadr berildi")
	}
	s.Sweep()
	if len(s.frames) != 0 {
		t.Fatal("Sweep eskirgan kadrni o‘chirmadi")
	}
}

func TestWatchCountsAndReleasesOnce(t *testing.T) {
	var w Watch
	a := w.Watch([]string{"x", "x", "y"}) // takroriy qurilma bir marta sanaladi
	b := w.Watch([]string{"x"})
	a()
	a() // ikkinchi chaqiruv hisoblagichni qayta kamaytirmaydi
	if !w.IsWatched("x") || w.IsWatched("y") {
		t.Fatalf("hisoblagich: %v", w.counts)
	}
	b()
	if w.IsWatched("x") {
		t.Fatal("hamma kuzatuv bo‘shatilgach qurilma kuzatilmoqda qoldi")
	}
}
