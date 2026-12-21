// Package thumbnails qurilma miniaturalari (apps/api/src/modules/thumbnails): JPEG qabul qilish (WS va imzolangan POST),
// o‘qituvchi oqimi va oxirgi kadrni o‘qish. Kadr faqat jarayon xotirasida turadi: diskka, DB’ga, outbox’ga, auditga va logga yozilmaydi.
package thumbnails

import (
	"sync"
	"time"
)

// packages/domain/src/thumbnails.ts bilan bir xil qiymatlar.
const (
	IntervalMS          = 1_000
	ServerMinIntervalMS = 400
	MaxBytes            = 262_144
	TTLMS               = 10_000
	StreamMaxBuffer     = 1_048_576
	StreamRecheckMS     = 30_000
	sweepInterval       = 10 * time.Second
)

// Put natijasi.
type PutResult int

const (
	Stored PutResult = iota
	TooFast
	NotJPEG
)

type frame struct {
	lessonID string // "" — dars tashqarisida (admin kuzatuvi ostida) olingan kadr
	jpeg     []byte
	seq      int64
	at       time.Time
}

// Frame Latest natijasi.
type Frame struct {
	JPEG []byte
	Seq  int64
	At   time.Time
}

// Store har qurilmaning faqat oxirgi kadri. Soat Now orqali: sinovlar vaqtni o‘zi boshqaradi.
type Store struct {
	Now       func() time.Time
	mu        sync.Mutex
	frames    map[string]*frame
	listeners map[int]func(deviceID, lessonID string)
	nextID    int
}

func (s *Store) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// Put JPEG SOI (FF D8 FF) tekshiriladi; shu doiradagi kadr 400 ms ichida qayta kelsa tashlanadi.
// jpeg Store’ga o‘tadi, chaqiruvchi uni o‘zgartirmasligi kerak.
func (s *Store) Put(deviceID, lessonID string, jpeg []byte) PutResult {
	if len(jpeg) < 3 || jpeg[0] != 0xff || jpeg[1] != 0xd8 || jpeg[2] != 0xff {
		return NotJPEG
	}
	at := s.now()
	s.mu.Lock()
	prev := s.frames[deviceID]
	if prev != nil && prev.lessonID == lessonID && at.Sub(prev.at) < ServerMinIntervalMS*time.Millisecond {
		s.mu.Unlock()
		return TooFast
	}
	if s.frames == nil {
		s.frames = map[string]*frame{}
	}
	seq := int64(1)
	if prev != nil {
		seq = prev.seq + 1
	}
	s.frames[deviceID] = &frame{lessonID: lessonID, jpeg: jpeg, seq: seq, at: at}
	listeners := make([]func(string, string), 0, len(s.listeners))
	for _, l := range s.listeners {
		listeners = append(listeners, l)
	}
	s.mu.Unlock()
	for _, l := range listeners {
		l(deviceID, lessonID)
	}
	return Stored
}

// OnFrame yangi saqlangan kadr haqida xabar (o‘qituvchi oqimi); kadrning o‘zi Latest orqali olinadi.
func (s *Store) OnFrame(listener func(deviceID, lessonID string)) (off func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listeners == nil {
		s.listeners = map[int]func(string, string){}
	}
	id := s.nextID
	s.nextID++
	s.listeners[id] = listener
	return func() {
		s.mu.Lock()
		delete(s.listeners, id)
		s.mu.Unlock()
	}
}

// Latest dars so‘rovi boshqa dars yoki dars tashqarisida olingan kadrni olmaydi; any faqat admin xona oqimi uchun.
func (s *Store) Latest(deviceID, lessonID string, any bool) (Frame, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := s.frames[deviceID]
	if f == nil || s.now().Sub(f.at) > TTLMS*time.Millisecond || !any && f.lessonID != lessonID {
		return Frame{}, false
	}
	return Frame{JPEG: f.jpeg, Seq: f.seq, At: f.at}, true
}

// Sweep muddati o‘tgan kadrlarni xotiradan olib tashlaydi.
func (s *Store) Sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for id, f := range s.frames {
		if now.Sub(f.at) > TTLMS*time.Millisecond {
			delete(s.frames, id)
		}
	}
}

// Clear barcha kadrlarni o‘chiradi (to‘xtatishda).
func (s *Store) Clear() {
	s.mu.Lock()
	s.frames = nil
	s.mu.Unlock()
}

// Watch admin xona oqimi qurilmalarni «kuzatilmoqda» qiladi (ulanish soni bilan): kuzatilmasa qurilma rasm yubormaydi.
// Faqat jarayon xotirasida: shu shlyuzdagi qabul (ingest) doirasi uchun. Heartbeat yo‘riqnomasi umumiy thumbnail_watches
// jadvalidan (Hub.persistWatch), chunki heartbeat istalgan shlyuzga kelishi mumkin.
type Watch struct {
	mu     sync.Mutex
	counts map[string]int
}

// Watch qaytgan funksiya bir marta ishlaydi: qayta chaqirish hisoblagichni ikki marta kamaytirmaydi.
func (w *Watch) Watch(deviceIDs []string) func() {
	seen := map[string]bool{}
	ids := make([]string, 0, len(deviceIDs))
	for _, id := range deviceIDs {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	w.mu.Lock()
	if w.counts == nil {
		w.counts = map[string]int{}
	}
	for _, id := range ids {
		w.counts[id]++
	}
	w.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			w.mu.Lock()
			defer w.mu.Unlock()
			for _, id := range ids {
				if w.counts[id]--; w.counts[id] <= 0 {
					delete(w.counts, id)
				}
			}
		})
	}
}

func (w *Watch) IsWatched(deviceID string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.counts[deviceID] > 0
}
