package commands

import (
	"sync"
	"sync/atomic"
)

// TargetChannel nishon navbatga kirsa yoki undan chiqsa trigger shu kanalga qurilma ID sini yuboradi (0046_message_notify.sql).
const TargetChannel = "ns_message_target"

// Channels qurilma kutuvchilari (WSS sessiyalari va long-poll so‘rovlari). PostgreSQL ishorasi faqat qurilma ID sini
// olib keladi, shuning uchun hub nusxalari bitta bazadan bir-birining buyruqlarini sezadi. Nol qiymati ishlatishga tayyor.
type Channels struct {
	mu      sync.Mutex
	devices map[string]map[chan struct{}]string // kanal → WSS sessiya ID si (long-poll uchun bo‘sh)
	gateway atomic.Pointer[messageEpoch]
}

func (c *Channels) subscribe(id, sessionID string, ch chan struct{}) func() {
	c.mu.Lock()
	if c.devices == nil {
		c.devices = make(map[string]map[chan struct{}]string)
	}
	if c.devices[id] == nil {
		c.devices[id] = make(map[chan struct{}]string)
	}
	c.devices[id][ch] = sessionID
	c.mu.Unlock()
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(c.devices[id], ch)
		if len(c.devices[id]) == 0 {
			delete(c.devices, id)
		}
	}
}

// Wake qurilmaning barcha kutuvchilarini uyg‘otadi (navbat bazadan qayta o‘qiladi).
func (c *Channels) Wake(deviceID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for ch := range c.devices[deviceID] {
		wake(ch)
	}
}

// WakeAll LISTEN qayta ulanganda: orada yo‘qolgan ishoralar uchun hamma navbat qayta o‘qiladi.
func (c *Channels) WakeAll() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, subscribers := range c.devices {
		for ch := range subscribers {
			wake(ch)
		}
	}
}

func wake(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}
