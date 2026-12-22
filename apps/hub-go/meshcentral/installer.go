package meshcentral

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

const maxAgentBytes = 64 << 20

// AgentSource mesh-agent-source.ts: service account bilan bino guruhini ta’minlaydi va o‘rnatuvchini MeshCentral’dan CA va
// hostname tekshiruvi bilan oladi. Har chaqiruv o‘z qisqa ulanishini ochadi (10 s so‘rov), yuklash 60 s bilan chegaralangan.
type AgentSource struct{ Options Options }

func (a AgentSource) Installer(ctx context.Context, groupName, arch string) (string, []byte, error) {
	opts := a.Options
	opts.RequestTimeout = 10 * time.Second
	client, err := NewClient(opts)
	if err != nil {
		return "", nil, err
	}
	if err := client.Connect(); err != nil {
		return "", nil, err
	}
	defer client.Close()
	meshid, err := EnsureDeviceGroup(ctx, client, groupName)
	if err != nil {
		return "", nil, err
	}
	path, err := AgentDownloadPath(meshid, arch)
	if err != nil {
		return "", nil, err
	}
	origin := HTTPSOrigin(opts.URL)
	dl, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(dl, "GET", origin+path, nil)
	if err != nil {
		return "", nil, err
	}
	res, err := (&http.Client{Transport: &http.Transport{TLSClientConfig: client.TLSConfig(), DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(req)
	if err != nil {
		return "", nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", nil, fmt.Errorf("HTTP %d from /meshagents", res.StatusCode)
	}
	bytes, err := io.ReadAll(io.LimitReader(res.Body, maxAgentBytes+1))
	if err != nil {
		return "", nil, err
	}
	if len(bytes) > maxAgentBytes {
		return "", nil, errors.New("agent too large")
	}
	if len(bytes) < 2 || string(bytes[:2]) != "MZ" {
		return "", nil, errors.New("downloaded file is not a Windows executable")
	}
	return meshid, bytes, nil
}

// HTTPSOrigin config.ts meshHttpsOrigin: MESHCENTRAL_URL (wss://host:port/control.ashx) dagi HTTPS origin.
func HTTPSOrigin(wssURL string) string {
	host := strings.SplitN(strings.TrimPrefix(wssURL, "wss://"), "/", 2)[0]
	return "https://" + host
}

// KeepConnected mesh.ts keepConnected: birinchi Connect() muvaffaqiyatsiz bo‘lsa klient qayta urinmaydi, shuning uchun hub
// MeshCentral’siz ham ishga tushadi va fonda eksponensial kutish bilan ulanadi. Keyingi uzilishlarni klient o‘zi tiklaydi.
func KeepConnected(ctx context.Context, c *Client, minDelay, maxDelay time.Duration) {
	for n := 0; ; n++ {
		err := c.Connect()
		if err == nil {
			log.Print("Connected to MeshCentral")
			return
		}
		code := CodeOf(err)
		if code != "" {
			code = ": " + code
		}
		log.Printf("MeshCentral connection failed%s; retrying", code)
		select {
		case <-ctx.Done():
			return
		case <-time.After(min(maxDelay, minDelay<<min(n, 30))):
		}
	}
}
