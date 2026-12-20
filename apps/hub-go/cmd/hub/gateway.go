package main

import (
	"context"
	"database/sql"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/receipts"
)

type messageEpoch struct {
	*receipts.MessageGateway
	ctx    context.Context
	cancel context.CancelFunc
}

// Nazorat ulanishi almashganda eski socketlar yopiladi. Yangi raqam bilan qayta autentifikatsiya kerak.
func (c *messageChannels) startControl(parent context.Context, db *sql.DB) (func(), error) {
	ctx, stop := context.WithCancel(parent)
	open := func() (*messageEpoch, error) {
		dial, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		g, err := receipts.OpenMessageGateway(dial, db)
		if err != nil {
			return nil, err
		}
		life, cancelLife := context.WithCancel(ctx)
		epoch := &messageEpoch{g, life, cancelLife}
		c.gateway.Store(epoch)
		return epoch, nil
	}
	first, err := open()
	if err != nil {
		stop()
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(500 * time.Millisecond)
		defer tick.Stop()
		for epoch := first; ; {
			if epoch != nil {
				select {
				case <-epoch.ctx.Done():
				case <-tick.C:
					probe, cancel := context.WithTimeout(epoch.ctx, time.Second)
					err := epoch.Ping(probe)
					cancel()
					if err == nil {
						continue
					}
				}
				c.gateway.Store(nil)
				epoch.cancel()
				epoch.Close()
			}
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				epoch, _ = open()
			}
		}
	}()
	return func() { stop(); <-done }, nil
}
