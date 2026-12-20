package hub

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const watchPath = "/api/v1/device/show"

var watchID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var errWatch = errors.New("ko'rsatuv tasdiqlanmadi")

type WatchStatus struct {
	LessonID string `json:"lessonId"`
	ShowID   string `json:"showId"`
}

type WatchGrant struct {
	URL   string `json:"url"`
	Role  string `json:"role"`
	Token string `json:"token"`
}

// WatchClient faqat Companion imzosi bilan ikki GET yo'lini ketma-ket o'qiydi.
type WatchClient struct{ client *Client }

func NewWatchClient(origin, deviceID string, key ed25519.PrivateKey, caPEM []byte) (*WatchClient, error) {
	var roots *x509.CertPool
	if caPEM != nil {
		var err error
		roots, err = x509.SystemCertPool()
		if err != nil {
			return nil, err
		}
		if err := addWatchRoots(roots, caPEM); err != nil {
			return nil, err
		}
	}
	c, err := newClient(origin, roots, NewSigner(deviceID, key, "companion", time.Now))
	if err != nil {
		return nil, err
	}
	return &WatchClient{client: c}, nil
}

// PEM dekoderi yaroqsiz kirish satrlarini o'tkazib yubormasligi uchun har blok chegarasini ajratamiz.
func addWatchRoots(roots *x509.CertPool, raw []byte) error {
	const begin = "-----BEGIN CERTIFICATE-----"
	const end = "-----END CERTIFICATE-----"
	rest := bytes.TrimSpace(raw)
	if len(rest) == 0 {
		return errWatch
	}
	for len(rest) > 0 {
		data, tail, ok := bytes.Cut(rest, []byte(end))
		if !ok || !bytes.HasPrefix(data, []byte(begin)) || bytes.Count(data, []byte("-----BEGIN ")) != 1 {
			return errWatch
		}
		block, _ := pem.Decode(rest[:len(data)+len(end)])
		if block == nil || block.Type != "CERTIFICATE" || len(block.Headers) != 0 {
			return errWatch
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return errWatch
		}
		roots.AddCert(cert)
		rest = bytes.TrimSpace(tail)
	}
	return nil
}

func (c *WatchClient) Close() { c.client.Close() }

func (c *WatchClient) get(ctx context.Context, path string, dst any) error {
	res, err := c.client.once(ctx, http.MethodGet, path, nil)
	if err != nil || res.status != http.StatusOK || json.Unmarshal(res.body, dst) != nil {
		return errWatch
	}
	return nil
}

func (c *WatchClient) Status(ctx context.Context) (WatchStatus, error) {
	var s WatchStatus
	if err := c.get(ctx, watchPath+"/status", &s); err != nil || !watchID.MatchString(s.ShowID) || !watchID.MatchString(s.LessonID) {
		return WatchStatus{}, errWatch
	}
	return s, nil
}

func (c *WatchClient) Grant(ctx context.Context, showID string) (WatchGrant, error) {
	var g WatchGrant
	if !watchID.MatchString(showID) {
		return g, errWatch
	}
	if err := c.get(ctx, watchPath+"?showId="+showID, &g); err != nil || g.Role != "watch" ||
		g.URL != "wss://"+strings.TrimPrefix(c.client.origin, "https://") || g.Token == "" {
		return WatchGrant{}, errWatch
	}
	for i := range len(g.Token) {
		if g.Token[i] < 0x21 || g.Token[i] > 0x7e {
			return WatchGrant{}, errWatch
		}
	}
	return g, nil
}
