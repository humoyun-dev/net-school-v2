package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

const maxHello = 16 << 10
const maxAU = 2 << 20

var invalid = errors.New("kanal ma’lumoti yaroqsiz")

type hello struct {
	Origin           string         `json:"origin"`
	URL              string         `json:"url"`
	Room             string         `json:"room"`
	Role             string         `json:"role"`
	Token            string         `json:"token"`
	FPS              int            `json:"fps"`
	KeyframeFeedback keyframeOption `json:"keyframeFeedback,omitempty"`
	// Hub vaqti minus shu kompyuter vaqti (ms). Orqada qolgan soat hub bergan tokenni "juda uzoq" deb rad etmasin; yubormaydiganlarda 0.
	ClockOffsetMs int64 `json:"clockOffsetMs,omitempty"`
	// Hub boshqa IP da topilgan bo‘lsa ulanish manzili. Sertifikat baribir origin nomi bilan tekshiriladi.
	Address string `json:"address,omitempty"`
}

// Maydon faqat nashrda true bo‘lishi mumkin. Eski mijoz uni yubormaydi.
type keyframeOption bool

func (f *keyframeOption) UnmarshalJSON(data []byte) error {
	if string(data) != "true" {
		return invalid
	}
	*f = true
	return nil
}

func readBlock(r io.Reader, limit uint32) ([]byte, error) {
	var n uint32
	if err := binary.Read(r, binary.BigEndian, &n); err != nil {
		return nil, err
	}
	if n == 0 || n > limit {
		return nil, invalid
	}
	data := make([]byte, n)
	_, err := io.ReadFull(r, data)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return data, err
}

func writeBlock(w io.Writer, data []byte) error {
	if len(data) == 0 || len(data) > maxAU {
		return invalid
	}
	if err := binary.Write(w, binary.BigEndian, uint32(len(data))); err != nil {
		return err
	}
	_, err := w.Write(data)
	return err
}

func decode(data []byte, v any) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	return d.Decode(v) == nil && d.Decode(new(any)) == io.EOF
}

func (h hello) valid(now time.Time) bool {
	now = now.Add(time.Duration(h.ClockOffsetMs) * time.Millisecond)
	u, err := url.Parse(h.Origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		h.Origin != "https://"+u.Host || h.URL != "wss://"+u.Host ||
		(h.Address != "" && net.ParseIP(h.Address) == nil) {
		return false
	}
	id, err := uuid.Parse(h.Room)
	if err != nil || id.String() != h.Room || id == uuid.Nil || (h.FPS != 15 && h.FPS != 30) {
		return false
	}

	// Bu faqat oldindan rad etish uchun. Imzo va ruxsatlarni LiveKit tekshiradi.
	var c struct {
		Iss, Sub, Identity string
		Nbf, Iat, Exp      int64
		Video              struct {
			Room                                     string
			RoomJoin, Hidden                         bool
			CanPublish, CanSubscribe, CanPublishData *bool
			CanPublishSources                        []string
		}
	}
	parts := strings.Split(h.Token, ".")
	if len(parts) != 3 || parts[0] == "" || parts[2] == "" {
		return false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	v := &c.Video
	if err != nil || !decode(payload, &c) || c.Iss == "" || c.Sub == "" || (c.Identity != "" && c.Identity != c.Sub) || c.Nbf > now.Unix() ||
		c.Exp <= now.Unix() || c.Exp > now.Add(10*time.Minute).Unix() || !v.RoomJoin || v.Room != h.Room ||
		v.CanPublish == nil || v.CanSubscribe == nil || v.CanPublishData == nil || *v.CanPublishData {
		return false
	}
	if h.Role == "watch" {
		return !bool(h.KeyframeFeedback) && *v.CanSubscribe && !*v.CanPublish && len(v.CanPublishSources) == 0
	}
	if h.Role != "publish" || !*v.CanPublish || *v.CanSubscribe || !slices.Contains(v.CanPublishSources, "screen_share") {
		return false
	}
	for _, s := range v.CanPublishSources {
		if s != "screen_share" && s != "screen_share_audio" {
			return false
		}
	}
	return true
}

// Annex B prefikslarini tekshiramiz. To‘liq IDR birligida SPS va PPS ham kelishi kerak.
func inspectAU(data []byte) (video, key bool) {
	start := []byte{0, 0, 1}
	i := bytes.Index(data, start)
	if i < 0 || i > 1 || (i == 1 && data[0] != 0) {
		return false, false
	}
	var sps, pps, idr bool
	for i >= 0 {
		data = data[i+3:]
		if len(data) == 0 || data[0]&0x80 != 0 {
			return false, false
		}
		switch data[0] & 31 {
		case 1:
			video = true
		case 5:
			video, idr = true, true
		case 7:
			sps = true
		case 8:
			pps = true
		case 6, 9, 12:
		default:
			return false, false
		}
		i = bytes.Index(data, start)
	}
	return video, idr && sps && pps
}
