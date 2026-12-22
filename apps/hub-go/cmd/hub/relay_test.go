package main

import (
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
	"github.com/lib/pq"
)

// Osilgan brauzerli sessiyani yopish (`Drop`) boshqa xonalarning buyruq uyg'onishini kechiktirmaydi.
func TestRelayDoesNotWaitForDrop(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	dropped, woken := make(chan string, 1), make(chan string, 1)
	notifications := make(chan *pq.Notification, 2)
	go relay{
		drop: func(id string) { dropped <- id; <-release },
		wake: func(id string) { woken <- id },
	}.run(notifications)
	notifications <- &pq.Notification{Channel: remotesessions.ClosedChannel, Extra: "session"}
	notifications <- &pq.Notification{Channel: "command_targets", Extra: "device"}
	defer close(notifications)
	for _, x := range []struct {
		got  <-chan string
		want string
	}{{dropped, "session"}, {woken, "device"}} {
		select {
		case id := <-x.got:
			if id != x.want {
				t.Fatalf("%s, kutilgan %s", id, x.want)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s kelmadi: sikl Drop'ni kutyapti", x.want)
		}
	}
}
