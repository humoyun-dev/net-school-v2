// Package media o‘qituvchi ekranini sinfga uzatish (apps/api/src/modules/media): LiveKit kirish tokeni, xona API’si va ko‘rsatuv yo‘llari.
package media

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// Config LIVEKIT_URL, LIVEKIT_API_KEY va LIVEKIT_API_SECRET (config.ts `media`).
type Config struct{ URL, APIKey, APISecret string }

var internalURL = regexp.MustCompile(`^http://[^/]+$`)

// ParseConfig config.ts qoidalari: manzil bo‘sh bo‘lsa nil (ekran uzatish o‘chiq); aks holda ichki `http://host:port`,
// kalit va kamida 32 belgili sir majburiy.
// LiveKit hub bilan bitta compose tarmog‘ida, brauzerlar hub’ning o‘z TLS’i orqali ulanadi; shuning uchun TLS emas, ichki HTTP.
func ParseConfig(url, apiKey, apiSecret string) (*Config, error) {
	if url == "" {
		return nil, nil
	}
	switch {
	case !internalURL.MatchString(url):
		return nil, errors.New("LIVEKIT_URL must be an internal http://host:port address")
	case apiKey == "":
		return nil, errors.New("LIVEKIT_API_KEY is required")
	case apiSecret == "":
		return nil, errors.New("LIVEKIT_API_SECRET is required")
	case len(apiSecret) < 32:
		return nil, errors.New("LIVEKIT_API_SECRET must be at least 32 characters")
	}
	return &Config{URL: url, APIKey: apiKey, APISecret: apiSecret}, nil
}

const tokenTTLSeconds = 600

// showLease o‘qituvchi paneli har 10 s yangilaydi; shuncha vaqt jim bo‘lsa ko‘rsatuv tugagan hisoblanadi.
const showLease = 30 * time.Second

type claims struct {
	Iss   string `json:"iss"`
	Sub   string `json:"sub"`
	Nbf   int64  `json:"nbf"`
	Exp   int64  `json:"exp"`
	Video any    `json:"video"`
}

// Grantlar: maydon tartibi Nest obyektlaridagidek (token baytlari shunga bog‘liq).
type publishGrant struct {
	Room              string   `json:"room"`
	RoomJoin          bool     `json:"roomJoin"`
	CanPublish        bool     `json:"canPublish"`
	CanSubscribe      bool     `json:"canSubscribe"`
	CanPublishData    bool     `json:"canPublishData"`
	CanPublishSources []string `json:"canPublishSources"`
}

type watchGrant struct {
	Room           string `json:"room"`
	RoomJoin       bool   `json:"roomJoin"`
	CanPublish     bool   `json:"canPublish"`
	CanSubscribe   bool   `json:"canSubscribe"`
	CanPublishData bool   `json:"canPublishData"`
	Hidden         bool   `json:"hidden,omitempty"`
}

type createGrant struct {
	RoomCreate bool `json:"roomCreate"`
}

func part(v any) string {
	raw, err := jsonord.Marshal(v)
	if err != nil { // grant turlari har doim marshal bo‘ladi
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(raw)
}

// AccessToken livekit.ts `accessToken`: HS256 JWT, 10 daqiqa umr, nbf 10 s oldin.
func AccessToken(c Config, identity string, video any, now time.Time) string {
	sec := now.UnixMilli() / 1000
	body := fmt.Sprintf(`%s.%s`, jwtHeader, part(claims{Iss: c.APIKey, Sub: identity, Nbf: sec - 10, Exp: sec + tokenTTLSeconds, Video: video}))
	mac := hmac.New(sha256.New, []byte(c.APISecret))
	mac.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// jwtHeader `{"alg":"HS256","typ":"JWT"}` (JSON.stringify tartibi).
var jwtHeader = base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))

// RoomService LiveKit Twirp RoomService: xona yaratish (ko‘rsatuv boshlanishida) va o‘chirish (outbox `media.close`).
type RoomService interface {
	CreateRoom(ctx context.Context, name string, emptyTimeoutSeconds int, now time.Time) error
	DeleteRoom(ctx context.Context, name string, now time.Time) error
}

// HTTPRooms RoomService’ning Twirp/HTTP amalga oshirilishi (5 soniya vaqt chegarasi).
type HTTPRooms struct {
	Config Config
	Client *http.Client
}

func (h *HTTPRooms) CreateRoom(ctx context.Context, name string, emptyTimeoutSeconds int, now time.Time) error {
	return h.call(ctx, "CreateRoom", struct {
		Name         string `json:"name"`
		EmptyTimeout int    `json:"emptyTimeout"`
	}{name, emptyTimeoutSeconds}, now, false)
}

// DeleteRoom allaqachon yo‘q xonani o‘chirish (404) maqsadga yetilgan hisoblanadi.
func (h *HTTPRooms) DeleteRoom(ctx context.Context, name string, now time.Time) error {
	return h.call(ctx, "DeleteRoom", struct {
		Room string `json:"room"`
	}{name}, now, true)
}

func (h *HTTPRooms) call(ctx context.Context, method string, payload any, now time.Time, missingOK bool) error {
	body, err := jsonord.Marshal(payload)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.Config.URL+"/twirp/livekit.RoomService/"+method, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+AccessToken(h.Config, "netschool-hub", createGrant{RoomCreate: true}, now))
	client := h.Client
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if (res.StatusCode < 200 || res.StatusCode > 299) && !(missingOK && res.StatusCode == http.StatusNotFound) {
		return fmt.Errorf("media server answered %d", res.StatusCode)
	}
	return nil
}
