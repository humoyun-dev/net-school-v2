//go:build contract

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
)

// command faqat `-tags contract` bilan yig‘ilgan sinov binarida: `hub meshcentral-contract` drayveri. Ishlab chiqarish binarida
// (command_default.go) bu rejim yo‘q: drayver ixtiyoriy MeshCentral action’ini yuboradi va principal parollarini chiqaradi.
func command(args []string) (bool, int) {
	switch {
	case len(args) == 0:
		return false, 0
	case len(args) == 1 && args[0] == "meshcentral-contract":
		if err := meshContract(os.Stdin, os.Stdout); err != nil {
			log.Print(err)
			return true, 1
		}
		return true, 0
	}
	return false, 2
}

// meshContract MeshCentral adapterini (va sinov shlyuzini) stdin/stdout JSON qatorlari orqali boshqaradi: faqat
// tests/contracts/go-meshcentral.contract.ts pinlangan haqiqiy MeshCentral’ga qarshi adapter holatlarini tekshiradi.
type contractCall struct {
	ID       int                              `json:"id"`
	Op       string                           `json:"op"`
	Client   string                           `json:"client"`
	Options  *contractOptions                 `json:"options"`
	Action   string                           `json:"action"`
	Payload  map[string]any                   `json:"payload"`
	ByTag    bool                             `json:"byTag"`
	Sites    map[string]meshcentral.SiteScope `json:"sites"`
	Site     string                           `json:"site"`
	Upstream meshcentral.UpstreamRef          `json:"upstream"`
	Type     string                           `json:"type"`
	Platform string                           `json:"platform"`
	Name     string                           `json:"name"`
	Mode     string                           `json:"mode"`
	Session  string                           `json:"session"`
	UserID   string                           `json:"userId"`
	MeshID   string                           `json:"meshid"`
	Arch     string                           `json:"arch"`
	// Sinov shlyuzi (contract_gateway.go).
	Cert, Key, Origin, FrameAncestor, IP string
	OffsetMs                             int
}

type contractOptions struct {
	URL, Username, Password, CA string
	ReconnectMinMs              int
	ReconnectMaxMs              int
}

func meshContract(in io.Reader, out io.Writer) error {
	var mu sync.Mutex
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	write := func(v any) {
		mu.Lock()
		defer mu.Unlock()
		enc.Encode(v)
	}
	clients := map[string]*meshcentral.Client{}
	var cmu sync.Mutex
	client := func(name string) (*meshcentral.Client, error) {
		cmu.Lock()
		defer cmu.Unlock()
		if c := clients[name]; c != nil {
			return c, nil
		}
		return nil, errors.New("unknown client " + name)
	}
	var wg sync.WaitGroup
	defer wg.Wait()
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 1<<20), 16<<20)
	for scanner.Scan() {
		var call contractCall
		if err := json.Unmarshal(scanner.Bytes(), &call); err != nil {
			return err
		}
		if call.Op == "client" {
			o := call.Options
			c, err := meshcentral.NewClient(meshcentral.Options{URL: o.URL, Username: o.Username, Password: o.Password, CA: []byte(o.CA),
				ReconnectMin: time.Duration(o.ReconnectMinMs) * time.Millisecond, ReconnectMax: time.Duration(o.ReconnectMaxMs) * time.Millisecond})
			if err == nil {
				cmu.Lock()
				clients[call.Client] = c
				cmu.Unlock()
			}
			write(reply(call.ID, nil, err))
			continue
		}
		wg.Go(func() { write(runContract(call, client, write)) })
	}
	cmu.Lock()
	defer cmu.Unlock()
	for _, c := range clients {
		c.Close()
	}
	return scanner.Err()
}

func reply(id int, result any, err error) map[string]any {
	if err == nil {
		return map[string]any{"id": id, "ok": true, "result": result}
	}
	out := map[string]any{"id": id, "ok": false, "message": err.Error()}
	var e *meshcentral.Error
	if errors.As(err, &e) {
		out["code"], out["detail"] = e.Code, e.Detail
	}
	return out
}

func runContract(call contractCall, client func(string) (*meshcentral.Client, error), write func(any)) map[string]any {
	if r, ok := runGateway(call, client, write); ok {
		return r
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if call.Op == "agentPath" {
		path, err := meshcentral.AgentDownloadPath(call.MeshID, call.Arch)
		return reply(call.ID, path, err)
	}
	c, err := client(call.Client)
	if err != nil {
		return reply(call.ID, nil, err)
	}
	port := meshcentral.NewDeviceManagement(c, call.Sites)
	principals := meshcentral.Principals{Client: c}
	switch call.Op {
	case "connect":
		return reply(call.ID, nil, c.Connect())
	case "close":
		c.Close()
		return reply(call.ID, nil, nil)
	case "request":
		msg, err := c.Request(ctx, call.Action, call.Payload, call.ByTag)
		return reply(call.ID, msg, err)
	case "listDevices":
		list, err := port.ListDevices(ctx, call.Site)
		return reply(call.ID, list, err)
	case "reconcile":
		res, err := port.ReconcileEnrollment(ctx, meshcentral.DeviceBinding{SiteID: call.Site, DeviceID: "device-1", Upstream: call.Upstream})
		return reply(call.ID, res, err)
	case "power":
		res, err := port.RequestPowerAction(ctx, meshcentral.PowerRequest{SiteID: call.Site, Upstream: call.Upstream, Type: call.Type})
		return reply(call.ID, res, err)
	case "forcePower":
		err := port.ForcePowerAction(ctx, meshcentral.ForcedPowerRequest{SiteID: call.Site, Upstream: call.Upstream, Type: call.Type, Platform: call.Platform})
		return reply(call.ID, nil, err)
	case "findGroup":
		group, err := port.FindDeviceGroup(ctx, call.Name)
		return reply(call.ID, group, err)
	case "ensureGroup":
		group, err := meshcentral.EnsureDeviceGroup(ctx, c, call.Name)
		return reply(call.ID, group, err)
	case "subscribe":
		// Hodisalar shu chaqiruv id’si bilan oqim bo‘lib keladi; obuna klient yopilguncha turadi.
		port.SubscribeDeviceEvents(func(e meshcentral.DeviceEvent) { write(map[string]any{"id": call.ID, "event": e}) })
		return reply(call.ID, nil, nil)
	case "principalCreate":
		p, err := principals.Create(ctx, call.Upstream, call.Mode, call.Session)
		return reply(call.ID, p, err)
	case "principalList":
		list, err := principals.ListSessionPrincipals(ctx)
		return reply(call.ID, list, err)
	case "principalRevoke":
		return reply(call.ID, nil, principals.Revoke(ctx, call.UserID))
	}
	return reply(call.ID, nil, errors.New("unknown op "+call.Op))
}
