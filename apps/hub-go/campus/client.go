package campus

// central-client.ts: kampus → markaz imzoli so‘rovlari (ADR 0005 qoidasi hub kaliti bilan). Ishonch faqat CENTRAL_CA
// ildizida (tizim ildizlari almashtiriladi), TLS tekshiruvi o‘chirilmaydi; proxy va redirect yo‘q.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// idleTimeout soket jimlik muddati (Node `timeout: 30_000`): yuklash qancha davom etmasin, ma’lumot kelib turishi kerak.
const idleTimeout = 30 * time.Second

// idleConn har o‘qish va yozishda muddatni suradi.
type idleConn struct{ net.Conn }

func (c idleConn) Read(p []byte) (int, error) {
	if err := c.SetDeadline(time.Now().Add(idleTimeout)); err != nil {
		return 0, err
	}
	return c.Conn.Read(p)
}

func (c idleConn) Write(p []byte) (int, error) {
	if err := c.SetDeadline(time.Now().Add(idleTimeout)); err != nil {
		return 0, err
	}
	return c.Conn.Write(p)
}

// signer markaz hub’ni taniydigan ID va kalit.
type signer struct {
	hubID string
	key   ed25519.PrivateKey
}

// readKey `campus-join` yozgan PKCS#8 PEM. Xato matniga kalit mazmuni tushmaydi.
func readKey(path string) (ed25519.PrivateKey, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	invalid := errors.New("campus key file is not an Ed25519 private key")
	block, _ := pem.Decode(raw)
	if block == nil {
		return nil, invalid
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, ok := parsed.(ed25519.PrivateKey)
	if err != nil || !ok {
		return nil, invalid
	}
	return key, nil
}

type client struct {
	url  string
	http *http.Client
	now  func() time.Time
	// Markaz har hub uchun qat’iy o‘suvchi vaqt talab qiladi (replay himoyasi), shuning uchun so‘rovlar navbat bilan:
	// keyingisi oldingisining javob sarlavhalari kelgandan keyin imzolanadi.
	mu   sync.Mutex
	last int64
}

func newClient(centralURL string, ca []byte, now func() time.Time) (*client, error) {
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return nil, errors.New("CENTRAL_CA must be a PEM certificate")
	}
	dialer := &net.Dialer{Timeout: idleTimeout}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := dialer.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return idleConn{conn}, nil
		},
		TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
		// Daqiqada bitta so‘rov: bo‘sh ulanishni saqlash (va u jimlik muddatida uzilishi) kerak emas.
		DisableKeepAlives:  true,
		DisableCompression: true,
	}
	return &client{url: strings.TrimSuffix(centralURL, "/"), now: now, http: &http.Client{Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

// signed javob sarlavhalari kelganda qaytadi; tanani chaqiruvchi o‘qiydi va yopadi.
func (c *client) signed(ctx context.Context, s signer, method, path string, body []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.url+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	// Vaqt navbat kelganda olinadi — kutish ±30 s oynani buzmaydi.
	c.last = max(c.now().UnixMilli(), c.last+1)
	stamp := strconv.FormatInt(c.last, 10)
	req.Header.Set("X-Ns-Hub-Id", s.hubID)
	req.Header.Set("X-Ns-Timestamp", stamp)
	req.Header.Set("X-Ns-Signature",
		base64.RawURLEncoding.EncodeToString(ed25519.Sign(s.key, deviceauth.SigningInput(method, req.URL.RequestURI(), stamp, body))))
	res, err := c.http.Do(req)
	var timeout net.Error
	if errors.As(err, &timeout) && timeout.Timeout() {
		return nil, errors.New("central hub did not answer in 30 s")
	}
	return res, err
}

// centralError holat kodi va markazning barqaror xato kodi (tanadan boshqa narsa olinmaydi).
func centralError(status int, body any) error {
	var code []string
	if o, ok := body.(*jsonord.Obj); ok {
		if e, ok := o.Get("error").(*jsonord.Obj); ok {
			for _, key := range []string{"code", "reason"} {
				if s, ok := e.Get(key).(string); ok {
					code = append(code, s)
				}
			}
		}
	}
	if len(code) == 0 {
		return fmt.Errorf("central hub answered %d", status)
	}
	return fmt.Errorf("central hub answered %d %s", status, strings.Join(code, "/"))
}
