package events

import "sync"

// Rooms xona voqealari uchun long-poll kutuvchilari (Nest ROOM_NOTIFIER). Nest’da u jarayon ichida edi; Go’da uyg‘otishni
// PostgreSQL `ns_notify_rooms` ishorasi beradi (notify.rooms outbox qatori), shuning uchun kutuvchi boshqa hub nusxasida bo‘lishi mumkin.
// Nol qiymati ishlatishga tayyor.
type Rooms struct {
	mu      sync.Mutex
	waiters map[string]map[chan struct{}]struct{}
}

// Subscribe xonaga kutuvchi qo‘shadi. Birinchi o‘qishdan oldin chaqiriladi: oradagi commit ishorasi yo‘qolmaydi.
func (r *Rooms) Subscribe(roomID string) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	r.mu.Lock()
	if r.waiters == nil {
		r.waiters = map[string]map[chan struct{}]struct{}{}
	}
	if r.waiters[roomID] == nil {
		r.waiters[roomID] = map[chan struct{}]struct{}{}
	}
	r.waiters[roomID][ch] = struct{}{}
	r.mu.Unlock()
	return ch, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		delete(r.waiters[roomID], ch)
		if len(r.waiters[roomID]) == 0 {
			delete(r.waiters, roomID)
		}
	}
}

func poke(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// Wake xonaning barcha kutuvchilarini uyg‘otadi (voqealar bazadan qayta o‘qiladi).
func (r *Rooms) Wake(roomID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for ch := range r.waiters[roomID] {
		poke(ch)
	}
}

// WakeAll LISTEN qayta ulanganda: orada yo‘qolgan ishoralar uchun hamma kutuvchi qayta o‘qiydi.
func (r *Rooms) WakeAll() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, set := range r.waiters {
		for ch := range set {
			poke(ch)
		}
	}
}

// Active kamida bitta kutuvchisi bor xonalar (markaziy so‘rovchi shularni kuzatadi).
func (r *Rooms) Active() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0, len(r.waiters))
	for id := range r.waiters {
		out = append(out, id)
	}
	return out
}

// Count xonadagi kutuvchilar soni.
func (r *Rooms) Count(roomID string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.waiters[roomID])
}
