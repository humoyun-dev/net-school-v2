package identity

import (
	"testing"
	"time"
)

// login-throttle.ts bilan bir xil: IP bo‘yicha 60 soniyalik oynada 30 ta urinish.
func TestThrottle(t *testing.T) {
	now := time.Unix(1000, 0)
	th := NewThrottle(func() time.Time { return now })
	for i := 0; i < 30; i++ {
		if !th.Hit("1.1.1.1") {
			t.Fatalf("%d-urinish rad etildi", i+1)
		}
	}
	if th.Hit("1.1.1.1") || !th.Hit("2.2.2.2") {
		t.Fatal("31-urinish rad etilib, boshqa IP o‘tishi kerak")
	}
	now = now.Add(60*time.Second - time.Millisecond)
	if th.Hit("1.1.1.1") {
		t.Fatal("oyna tugamagan")
	}
	now = now.Add(time.Millisecond)
	if !th.Hit("1.1.1.1") {
		t.Fatal("oyna aniq 60 soniyada yangilanadi")
	}
}

func TestThrottleEvictsExpired(t *testing.T) {
	now := time.Unix(1000, 0)
	th := NewThrottle(func() time.Time { return now })
	for i := range 10_001 {
		th.Hit(string(rune(0x10000 + i)))
	}
	now = now.Add(time.Minute)
	th.Hit("fresh")
	if len(th.hits) != 1 {
		t.Fatalf("eskirgan yozuvlar tozalanmadi: %d", len(th.hits))
	}
}
