package main

import (
	"errors"
	"os"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/media"
)

// settings NestJS config.ts dan Go ko‘chirgan yo‘llar kerak qiladigan qismi.
type settings struct {
	PublicOrigin string
	// RecordingsEnabled: RECORDINGS_ENABLED=true (darsda yozuvga ruxsat berish mumkin).
	RecordingsEnabled bool
	// Media: LiveKit; nil bo‘lsa ekran uzatish o‘chiq.
	Media *media.Config
}

// readEnv config.ts `read`: `NAME_FILE` (Docker secret) bo‘lsa fayldan o‘qiladi va JS trim qilinadi.
func readEnv(getenv func(string) string, name string) (string, error) {
	if file := getenv(name + "_FILE"); file != "" {
		raw, err := os.ReadFile(file)
		return httpx.JSTrim(string(raw)), err
	}
	return getenv(name), nil
}

func loadSettings(getenv func(string) string) (settings, error) {
	s := settings{PublicOrigin: getenv("PUBLIC_ORIGIN")}
	enabled, err := readEnv(getenv, "RECORDINGS_ENABLED")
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
	var url, key, secret string
	for name, dst := range map[string]*string{"LIVEKIT_URL": &url, "LIVEKIT_API_KEY": &key, "LIVEKIT_API_SECRET": &secret} {
		if *dst, err = readEnv(getenv, name); err != nil {
			return s, err
		}
	}
	s.Media, err = media.ParseConfig(url, key, secret)
	return s, err
}
