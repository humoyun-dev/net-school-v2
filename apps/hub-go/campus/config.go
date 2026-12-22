package campus

import "github.com/humoyun-dev/net-school/apps/hub-go/internal/env"

// Config config.ts `campus`: markaz manzili, CA pin va kampus kaliti fayli.
type Config struct {
	CentralURL string
	CA         []byte
	KeyFile    string
}

// LoadConfig config.ts `loadCampusConfig` (hub va netschool-admin uchun): CENTRAL_URL berilmasa nil; berilsa CA (pin) va
// kalit fayli majburiy. problems hamma muammoni tartib bilan aytadi; err — `_FILE` o‘qilmadi.
func LoadConfig(getenv func(string) string) (config *Config, problems []string, err error) {
	url, err := env.Read(getenv, "CENTRAL_URL")
	if err != nil || url == "" {
		return nil, nil, err
	}
	if !env.IsHTTPSOrigin(url) {
		problems = append(problems, "CENTRAL_URL must be an https origin without a path")
	}
	ca, err := env.Read(getenv, "CENTRAL_CA")
	if err != nil {
		return nil, nil, err
	}
	if ca == "" {
		problems = append(problems, "CENTRAL_CA_FILE is required when CENTRAL_URL is set")
	}
	// Fayl yo‘li: mazmuni bu yerda o‘qilmaydi.
	keyFile := getenv("CAMPUS_KEY_FILE")
	if keyFile == "" {
		problems = append(problems, "CAMPUS_KEY_FILE is required when CENTRAL_URL is set")
	}
	return &Config{CentralURL: url, CA: []byte(ca), KeyFile: keyFile}, problems, nil
}
