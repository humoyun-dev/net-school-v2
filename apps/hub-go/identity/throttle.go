package identity

import (
	"sync"
	"time"
)

const (
	throttleLimit  = 30
	throttleWindow = time.Minute
)

// Throttle login-throttle.ts ning nusxasi: IP bo‘yicha oynada `throttleLimit` dan oshsa rad.
// shortcut: hisoblagich jarayon xotirasida (Nest’dagi kabi), shuning uchun ikki Go shlyuzi alohida sanaydi; ko‘p shlyuz kerak bo‘lsa umumiy PG jadvaliga o‘tkaziladi.
// Kalit soket manzili: hub oldida L4 balansirovshchik (PROXY protokolisiz) tursa, hamma mijoz bitta kalitga tushadi.
type Throttle struct {
	mu   sync.Mutex
	now  func() time.Time
	hits map[string]*hitWindow
}

type hitWindow struct {
	start time.Time
	count int
}

func NewThrottle(now func() time.Time) *Throttle {
	return &Throttle{now: now, hits: make(map[string]*hitWindow)}
}

// Hit urinishni hisoblaydi; false — chegaradan oshdi (429).
func (t *Throttle) Hit(ip string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	if len(t.hits) > 10_000 {
		for key, w := range t.hits {
			if now.Sub(w.start) >= throttleWindow {
				delete(t.hits, key)
			}
		}
	}
	w := t.hits[ip]
	if w == nil || now.Sub(w.start) >= throttleWindow {
		t.hits[ip] = &hitWindow{start: now, count: 1}
		return true
	}
	w.count++
	return w.count <= throttleLimit
}
