package main

import (
	"cmp"
	"errors"
	"math"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/humoyun-dev/net-school/apps/hub-go/campus"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/env"
	"github.com/humoyun-dev/net-school/apps/hub-go/media"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
)

// settings NestJS config.ts dan Go ko‘chirgan yo‘llar kerak qiladigan qismi.
type settings struct {
	PublicOrigin string
	// HubName: HUB_NAME — route_usage jurnalidagi nom; nusxalarda har xil, qayta ishga tushganda o‘zgarmas. Standart "hub".
	HubName string
	// RecordingsEnabled: RECORDINGS_ENABLED=true (darsda yozuvga ruxsat berish mumkin).
	RecordingsEnabled bool
	// Media: LiveKit; nil bo‘lsa ekran uzatish o‘chiq.
	Media *media.Config
	// Fayllar va yozuvlar arxivi (maintenance tozalashi): config.ts `files` va `recordings`. FilesDir bo‘sh — dars fayllari o‘chiq.
	FilesDir                string
	FilesRetentionDays      int
	FilesMaxBytes           int64
	FilesQuotaBytes         int64
	RecordingsDir           string
	RecordingsRetentionDays int
	RecordingsQuotaBytes    int64
	RecordingsMaxSegment    int64
	// Extensions do‘kondagi NetSchool extension ID’lari (Helper forcelist’i uchun): NETSCHOOL_EXTENSION_ID_CHROME/EDGE; null — chiqarilmagan.
	Extensions policy.Extensions
	// TrustedProxies: TRUSTED_PROXY_ADDRESSES (config.ts): shu soket manzillaridan kelgan X-Forwarded-For ishoniladi
	// (login va claim cheklovi mijoz manzili bo‘yicha); bo‘sh — hech biri.
	TrustedProxies map[string]bool
	// WorkersGo: HUB_WORKERS_OWNER=go (NestJS bilan bir xil o‘zgaruvchi): fon ishchilarini Go nusxalari bajaradi.
	WorkersGo bool
	// WebDir: WEB_DIST_DIR (ichida index.html); bo‘sh — panel berilmaydi. GatewayOrigin: GATEWAY_PUBLIC_ORIGIN (CSP frame-src), bo‘sh — 'none'.
	WebDir, GatewayOrigin string
	// EventsPoll: HUB_EVENTS_POLL_MS. Markaziy so‘rovchi /events kutuvchilari bor xonalarni shu oraliqda bitta so‘rov bilan
	// tekshiradi (ishora kelmasa ham voqea kechikmasin: notify.rooms ni NestJS ishchisi bajarsa PostgreSQL ishorasi chiqmaydi).
	// 0 — standart: NestJS ishchilari bilan 1 s, HUB_WORKERS_OWNER=go bilan 30 s (ishora asosiy yo‘l, so‘rovchi faqat zaxira).
	EventsPoll time.Duration
	// Mesh MeshCentral va masofaviy sessiya shlyuzi (config.ts mesh, meshInstanceId, gateway); nil — MESHCENTRAL_URL berilmagan.
	Mesh *meshSettings
	// Software paket ombori (config.ts `software`); nil — PACKAGES_DIR berilmagan.
	Software *software.Config
	// Central kampus rejimi (config.ts `campus`); nil — CENTRAL_URL berilmagan. Sinxronlashni faqat ishchilar egasi qiladi.
	Central *campus.Config
	// CampusSync HUB_CAMPUS_SYNC_MS: kampus sinxronlash oralig‘i; 0 — 60 s.
	CampusSync time.Duration
}

type meshSettings struct {
	URL, Username, Password string
	CA                      []byte
	InstanceID              string
	GatewayOrigin           string
	GatewayPort             int
}

var hubName = regexp.MustCompile(`^[A-Za-z0-9.-]{1,64}$`)

// extensionID config.ts: do‘kondagi extension ID’si 32 ta a–p harfi.
var extensionID = regexp.MustCompile(`^[a-p]{32}$`)

func (s settings) eventsPoll() time.Duration {
	switch {
	case s.EventsPoll > 0:
		return s.EventsPoll
	case s.WorkersGo:
		return 30 * time.Second
	}
	return time.Second
}

func loadSettings(getenv func(string) string) (settings, error) {
	s := settings{PublicOrigin: getenv("PUBLIC_ORIGIN")}
	if !env.IsHTTPSOrigin(s.PublicOrigin) {
		return s, errors.New("PUBLIC_ORIGIN must be an https origin without a path")
	}
	// Konteyner ID si emas: jurnal tekshiruvi nomni qayta ishga tushishlar bo‘ylab bog‘laydi.
	if s.HubName = cmp.Or(getenv("HUB_NAME"), "hub"); !hubName.MatchString(s.HubName) {
		return s, errors.New("HUB_NAME must be 1-64 letters, digits, dots or -")
	}
	enabled, err := env.Read(getenv, "RECORDINGS_ENABLED")
	if err != nil {
		return s, err
	}
	switch enabled {
	case "", "false":
	case "true":
		s.RecordingsEnabled = true
	default:
		return s, errors.New("RECORDINGS_ENABLED must be true or false")
	}
	if s.FilesDir, err = env.Read(getenv, "FILES_DIR"); err != nil {
		return s, err
	}
	if s.RecordingsDir, err = env.Read(getenv, "RECORDINGS_DIR"); err != nil {
		return s, err
	}
	if s.RecordingsDir == "" {
		s.RecordingsDir = "/var/lib/netschool/recordings"
	}
	for _, field := range []struct {
		name     string
		fallback float64
		max      float64
		dst      func(int64)
	}{
		{"FILES_RETENTION_DAYS", 30, 3650, func(n int64) { s.FilesRetentionDays = int(n) }},
		{"RECORDINGS_RETENTION_DAYS", 7, 3650, func(n int64) { s.RecordingsRetentionDays = int(n) }},
		{"RECORDINGS_QUOTA_BYTES", 1 << 40, 1<<53 - 1, func(n int64) { s.RecordingsQuotaBytes = n }},
		{"FILES_MAX_BYTES", 100 << 20, 1<<31 - 1, func(n int64) { s.FilesMaxBytes = n }},
		{"FILES_QUOTA_BYTES", 20 << 30, 1<<53 - 1, func(n int64) { s.FilesQuotaBytes = n }},
		{"RECORDINGS_MAX_SEGMENT_BYTES", 32 << 20, 1<<31 - 1, func(n int64) { s.RecordingsMaxSegment = n }},
	} {
		n, err := positiveInt(getenv(field.name), field.fallback, field.max)
		if err != nil {
			return s, errors.New(field.name + " must be a positive integer")
		}
		field.dst(n)
	}
	for _, field := range []struct {
		name string
		dst  **string
	}{{"NETSCHOOL_EXTENSION_ID_CHROME", &s.Extensions.Chrome}, {"NETSCHOOL_EXTENSION_ID_EDGE", &s.Extensions.Edge}} {
		id, err := env.Read(getenv, field.name)
		if err != nil {
			return s, err
		}
		if id == "" {
			continue
		}
		if !extensionID.MatchString(id) {
			return s, errors.New(field.name + " must be a 32-letter extension id")
		}
		*field.dst = &id
	}
	if s.WebDir, err = env.Read(getenv, "WEB_DIST_DIR"); err != nil {
		return s, err
	}
	if s.WebDir != "" {
		if _, err := os.Stat(filepath.Join(s.WebDir, "index.html")); err != nil {
			return s, errors.New("WEB_DIST_DIR must contain index.html")
		}
	}
	if s.GatewayOrigin, err = env.Read(getenv, "GATEWAY_PUBLIC_ORIGIN"); err != nil {
		return s, err
	}
	if s.GatewayOrigin != "" && !env.IsHTTPSOrigin(s.GatewayOrigin) {
		return s, errors.New("GATEWAY_PUBLIC_ORIGIN must be an https origin without a path")
	}
	if s.Software, err = loadSoftware(getenv); err != nil {
		return s, err
	}
	if s.TrustedProxies, err = httpx.ParseTrustedProxies(getenv("TRUSTED_PROXY_ADDRESSES")); err != nil {
		return s, err
	}
	switch getenv("HUB_WORKERS_OWNER") {
	case "", "nest":
	case "go":
		s.WorkersGo = true
	default:
		return s, errors.New("HUB_WORKERS_OWNER must be nest or go")
	}
	if raw := getenv("HUB_CAMPUS_SYNC_MS"); raw != "" {
		ms, err := strconv.Atoi(raw)
		if err != nil || ms < 1 || ms > 3_600_000 {
			return s, errors.New("HUB_CAMPUS_SYNC_MS must be a whole number of milliseconds between 1 and 3600000")
		}
		s.CampusSync = time.Duration(ms) * time.Millisecond
	}
	if s.Central, err = loadCampus(getenv); err != nil {
		return s, err
	}
	if raw := getenv("HUB_EVENTS_POLL_MS"); raw != "" {
		ms, err := strconv.Atoi(raw)
		if err != nil || ms < 1 || ms > 3_600_000 {
			return s, errors.New("HUB_EVENTS_POLL_MS must be a whole number of milliseconds between 1 and 3600000")
		}
		s.EventsPoll = time.Duration(ms) * time.Millisecond
	}
	if s.Mesh, err = loadMesh(getenv); err != nil {
		return s, err
	}
	// Shlyuz registry’si Go xotirasida: uning sessiyalarini yopadigan remote.revoke va qayta ishga tushishdagi reconciler ham Go’da
	// bo‘lishi shart. `nest` egasida NestJS yopgan sessiyaning soketi, cookie’si va principal’i Go shlyuzida tirik qolardi.
	if s.Mesh != nil && !s.WorkersGo {
		return s, errors.New("MESHCENTRAL_URL requires HUB_WORKERS_OWNER=go")
	}
	var url, key, secret string
	// Tartib qat’iy: bir nechta `_FILE` o‘qilmasa, doim birinchisi (URL, kalit, sir) xabar qilinadi.
	for _, field := range []struct {
		name string
		dst  *string
	}{{"LIVEKIT_URL", &url}, {"LIVEKIT_API_KEY", &key}, {"LIVEKIT_API_SECRET", &secret}} {
		if *field.dst, err = env.Read(getenv, field.name); err != nil {
			return s, err
		}
	}
	s.Media, err = media.ParseConfig(url, key, secret)
	return s, err
}

var (
	thumbprint = regexp.MustCompile(`^[0-9a-f]{40}$`)
	updateKey  = regexp.MustCompile(`^[A-Za-z0-9+/]{43}=$`)
)

// loadSoftware config.ts: PACKAGES_DIR, SOFTWARE_MAX_BYTES, SOFTWARE_PUBLISHERS, UPDATE_PUBLIC_KEY (NestJS bilan bir xil ombor).
// loadCampus config.ts `loadCampusConfig`; hub birinchi muammoni xabar qiladi.
func loadCampus(getenv func(string) string) (*campus.Config, error) {
	config, problems, err := campus.LoadConfig(getenv)
	if err == nil && len(problems) > 0 {
		err = errors.New(problems[0])
	}
	return config, err
}

func loadSoftware(getenv func(string) string) (*software.Config, error) {
	dir, err := env.Read(getenv, "PACKAGES_DIR")
	if err != nil {
		return nil, err
	}
	maxBytes, err := positiveInt(getenv("SOFTWARE_MAX_BYTES"), 1<<31, 1<<31)
	if err != nil {
		return nil, errors.New("SOFTWARE_MAX_BYTES must be a positive integer up to 2147483648")
	}
	// Admin thumbprintlarni `certmgr` dan nusxalaydi: bo‘sh joy, ':' va ko‘rinmas belgilar olib tashlanadi.
	raw, err := env.Read(getenv, "SOFTWARE_PUBLISHERS")
	if err != nil {
		return nil, err
	}
	var publishers []string
	for _, entry := range strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == ';' }) {
		p := strings.ToLower(strings.Map(func(r rune) rune {
			if unicode.IsSpace(r) || r == ':' || r == '\u200e' || r == '\ufeff' {
				return -1
			}
			return r
		}, entry))
		if p == "" {
			continue
		}
		if !thumbprint.MatchString(p) {
			return nil, errors.New("SOFTWARE_PUBLISHERS must be certificate thumbprints (40 hex digits), separated by commas")
		}
		publishers = append(publishers, p)
	}
	key, err := env.Read(getenv, "UPDATE_PUBLIC_KEY")
	if err != nil {
		return nil, err
	}
	if key != "" && !updateKey.MatchString(key) {
		return nil, errors.New("UPDATE_PUBLIC_KEY must be a base64 Ed25519 public key")
	}
	releases, err := env.Read(getenv, "RELEASES_DIR")
	if err != nil {
		return nil, err
	}
	if dir == "" {
		return nil, nil
	}
	return &software.Config{ReleasesDir: releases, Dir: dir, MaxBytes: min(maxBytes, 1<<31-1), Publishers: publishers, UpdateKey: key}, nil
}

// positiveInt config.ts `number`: `Number(env || fallback)` butun, 0 dan katta va max dan oshmaydigan son.
// shortcut: JS `Number` ning o‘n oltilik (`0x10`) va ikkilik yozuvi qabul qilinmaydi; amalda faqat o‘nlik butun sonlar beriladi.
func positiveInt(raw string, fallback, max float64) (int64, error) {
	value := fallback
	if raw != "" {
		var err error
		if value, err = strconv.ParseFloat(strings.TrimSpace(raw), 64); err != nil {
			return 0, err
		}
	}
	if value != math.Trunc(value) || value <= 0 || value > max {
		return 0, errors.New("out of range")
	}
	return int64(value), nil
}

var (
	meshURLPattern    = regexp.MustCompile(`^wss://[^/]+/.+`)
	instanceIDPattern = regexp.MustCompile(`(?i)^[a-z0-9_-]{1,64}$`)
)

// loadMesh config.ts: MESHCENTRAL_URL berilsa login, parol va CA (PEM matni, `_FILE` ham) majburiy, shlyuz origin’i ham.
// Xatolar config.ts dagi tartib va matnda; birinchisi qaytadi.
func loadMesh(getenv func(string) string) (*meshSettings, error) {
	raw, err := env.Read(getenv, "MESHCENTRAL_URL")
	if err != nil || raw == "" {
		return nil, err
	}
	m := &meshSettings{URL: raw, InstanceID: getenv("MESH_INSTANCE_ID")}
	if !meshURLPattern.MatchString(raw) {
		return nil, errors.New("MESHCENTRAL_URL must be a wss:// URL")
	}
	var ca string
	for _, field := range []struct {
		name string
		dst  *string
	}{{"MESHCENTRAL_USERNAME", &m.Username}, {"MESHCENTRAL_PASSWORD", &m.Password}, {"MESHCENTRAL_CA", &ca}} {
		if *field.dst, err = env.Read(getenv, field.name); err != nil {
			return nil, err
		}
		if *field.dst == "" {
			return nil, errors.New(field.name + " is required")
		}
	}
	m.CA = []byte(ca)
	if m.InstanceID == "" {
		m.InstanceID = "local"
	}
	if !instanceIDPattern.MatchString(m.InstanceID) {
		return nil, errors.New("MESH_INSTANCE_ID must be 1-64 letters, digits, _ or -")
	}
	if m.GatewayOrigin, err = env.Read(getenv, "GATEWAY_PUBLIC_ORIGIN"); err != nil {
		return nil, err
	}
	if m.GatewayOrigin == "" {
		return nil, errors.New("GATEWAY_PUBLIC_ORIGIN is required when MESHCENTRAL_URL is set")
	}
	if !env.IsHTTPSOrigin(m.GatewayOrigin) {
		return nil, errors.New("GATEWAY_PUBLIC_ORIGIN must be an https origin without a path")
	}
	m.GatewayPort = 8444
	if v := getenv("GATEWAY_PORT"); v != "" {
		n, ok := httpx.JSNumber(v)
		if !ok || n != math.Trunc(n) || n < 1 || n > 65535 {
			return nil, errors.New("GATEWAY_PORT must be a port number")
		}
		m.GatewayPort = int(n)
	}
	return m, nil
}

// gatewayAddr shlyuz HUB_ADDR hostida GATEWAY_PORT’da tinglaydi (config.ts: port API_PORT’dan farq qilishi shart).
func gatewayAddr(apiAddr string, port int) (string, error) {
	host, apiPort, err := net.SplitHostPort(apiAddr)
	if err != nil {
		return "", errors.New("HUB_ADDR yaroqsiz")
	}
	if strconv.Itoa(port) == apiPort {
		return "", errors.New("GATEWAY_PORT must differ from API_PORT")
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), nil
}
