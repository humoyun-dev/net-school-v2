package events

import (
	"testing"
	"time"
)

func TestRoomsWake(t *testing.T) {
	var r Rooms
	a, offA := r.Subscribe("room-a")
	b, offB := r.Subscribe("room-b")
	defer offB()
	r.Wake("room-a")
	r.Wake("room-a") // to‘lib ketmaydi: bitta ishora yetadi
	select {
	case <-a:
	case <-time.After(time.Second):
		t.Fatal("room-a uyg‘onmadi")
	}
	select {
	case <-a:
		t.Fatal("ikkinchi ishora to‘plandi")
	case <-b:
		t.Fatal("room-b uyg‘onmasligi kerak edi")
	default:
	}
	r.WakeAll()
	for _, ch := range []<-chan struct{}{a, b} {
		select {
		case <-ch:
		case <-time.After(time.Second):
			t.Fatal("WakeAll uyg‘otmadi")
		}
	}
	offA()
	r.Wake("room-a") // obunasiz: panik yo‘q
	if len(r.waiters) != 1 {
		t.Fatalf("obuna tozalanmadi: %v", r.waiters)
	}
}
