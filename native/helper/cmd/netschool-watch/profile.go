package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
)

const maxProfileFile = 1 << 20

var errProfile = errors.New("Companion profili yaroqsiz")
var profileID = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

type profile struct {
	Origin     string `json:"hubOrigin"`
	DeviceID   string `json:"deviceId"`
	SiteID     string `json:"siteId"`
	PublicKey  string `json:"publicKey"`
	EnrolledAt string `json:"enrolledAt"`
}

// Katalogni tutqich orqali ochamiz. Havola yoki ochilish paytida almashtirilgan obyekt rad etiladi.
func openChildDir(root *os.Root, name string) (*os.Root, error) {
	before, err := root.Lstat(name)
	if err != nil || !before.IsDir() || isReparse(before) {
		return nil, errProfile
	}
	child, err := root.OpenRoot(name)
	if err != nil {
		return nil, errProfile
	}
	after, err := child.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		child.Close()
		return nil, errProfile
	}
	return child, nil
}

func profileFile(root *os.Root, name string, optional bool) ([]byte, error) {
	before, err := root.Lstat(name)
	if optional && errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil || !before.Mode().IsRegular() || isReparse(before) || before.Size() <= 0 || before.Size() > maxProfileFile {
		return nil, errProfile
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, errProfile
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil || !os.SameFile(before, after) {
		return nil, errProfile
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxProfileFile+1))
	if err != nil || len(raw) == 0 || len(raw) > maxProfileFile {
		return nil, errProfile
	}
	return raw, nil
}

// Enroll yo'l, query, userinfo va standart portni o'z ichiga olmagan HTTPS origin yozadi.
func validOrigin(origin string) bool {
	if hub.CheckOrigin(origin) != nil {
		return false
	}
	u, _ := url.Parse(origin)
	if origin != "https://"+u.Host || strings.ContainsAny(u.Host, "%\\") ||
		strings.ToLower(u.Host) != u.Host || strings.HasSuffix(u.Host, ":") {
		return false
	}
	for _, ch := range u.Host {
		if ch > 127 {
			return false
		}
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		return err == nil && n != 443 && strconv.FormatUint(n, 10) == port
	}
	return true
}

// Profilni yozgan Companion va broker maydon nomlari hamda hub manzilini bir xil talqin qilishi kerak.
func decodeProfile(raw []byte) (profile, error) {
	var p profile
	remaining := map[string]*string{
		"hubOrigin": &p.Origin, "deviceId": &p.DeviceID, "siteId": &p.SiteID,
		"publicKey": &p.PublicKey, "enrolledAt": &p.EnrolledAt,
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if open, err := d.Token(); err != nil || open != json.Delim('{') {
		return profile{}, errProfile
	}
	for d.More() {
		field, err := d.Token()
		name, ok := field.(string)
		dest := remaining[name]
		if err != nil || !ok || dest == nil || d.Decode(dest) != nil {
			return profile{}, errProfile
		}
		delete(remaining, name)
	}
	if end, err := d.Token(); err != nil || end != json.Delim('}') || len(remaining) != 0 || d.Decode(new(any)) != io.EOF {
		return profile{}, errProfile
	}
	if !profileID.MatchString(p.DeviceID) || !profileID.MatchString(p.SiteID) || !validOrigin(p.Origin) {
		return profile{}, errProfile
	}
	if _, err := time.Parse(time.RFC3339Nano, p.EnrolledAt); err != nil {
		return profile{}, errProfile
	}
	return p, nil
}

func loadProfile(root *os.Root) (string, *hub.WatchClient, error) {
	raw, err := profileFile(root, "device.json", false)
	if err != nil {
		return "", nil, err
	}
	p, err := decodeProfile(raw)
	if err != nil {
		return "", nil, err
	}
	keyPEM, err := profileFile(root, "device.key", false)
	if err != nil {
		return "", nil, err
	}
	key, err := hub.ParseKey(keyPEM)
	clear(keyPEM)
	if err != nil {
		return "", nil, errProfile
	}
	pub, err := hub.EncodePublicKey(key.Public().(ed25519.PublicKey))
	if err != nil || pub != p.PublicKey {
		return "", nil, errProfile
	}
	ca, err := profileFile(root, "hub-ca.pem", true)
	if err != nil {
		return "", nil, err
	}
	client, err := hub.NewWatchClient(p.Origin, p.DeviceID, key, ca)
	return p.Origin, client, err
}
