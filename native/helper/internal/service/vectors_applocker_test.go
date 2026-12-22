package service

// .NET OS cheklovlari (`NetSchool.Device/Helper`) uchun vektorlar va Go yozgan holat fayllari: AppLocker XML'i,
// hub siyosatidan o'qilgan `os` qismi, AppLocker va oboi jurnallari, os-state.json.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/applocker"
	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/osrules"
)

type vAppLocker struct {
	Appx        []applocker.Package `json:"appx"`
	Allowed     []hub.AllowedApp    `json:"allowed"`
	Collections map[string]string   `json:"collections"`
}

// Paketlar va istisnolar: XML escape, registrsiz takror, `*`, bo'sh maydon, kirill va boshqa registr qoidalari.
var (
	vAppx = []applocker.Package{
		{Publisher: `CN=A & B "Q" <x>`, Name: "pubB.App"},
		{Publisher: "CN=Microsoft Windows", Name: "Microsoft.Windows.Calculator"},
		{Publisher: "CN=Microsoft Windows", Name: "Microsoft.Windows.Calculator"},
		{Publisher: "CN=Ünïcode ʼ", Name: "ǅ.ﬁ.ı.ß 'x'"},
		{Publisher: "CN=Z", Name: ""},
		{Publisher: "", Name: "x"},
		{Publisher: "CN=\U0001F600", Name: "emoji"},
		{Publisher: "CN=￭", Name: "halfwidth"},
	}
	vAllowed = []hub.AllowedApp{
		{Name: "Zoom <\"&'>", Publisher: `O=Zoom Video, L=San "Jose", C=US`, Product: "Zoom"},
		{Name: "Telegram", Publisher: "O=Telegram FZ-LLC, C=AE", Product: "Telegram Desktop"},
		{Name: "Telegram 2", Publisher: "o=telegram fz-llc, c=ae", Product: "TELEGRAM desktop"},
		{Name: "yulduzcha", Publisher: "O=Acme", Product: "*"},
		{Name: "", Publisher: "O=Acme", Product: "Bo'sh nom"},
		{Name: "Maktab", Publisher: "O=ООО Школа, C=RU", Product: "журнал"},
		{Name: "Turk", Publisher: "O=ışık ǆ ſ, C=TR", Product: "ŉ ß"},
		{Name: "Ikki tovar", Publisher: "O=Acme", Product: "b"},
		{Name: "Bir tovar", Publisher: "O=Acme", Product: "A"},
		{Name: "  bo'shliqli", Publisher: "O=Acme", Product: "c"},
		{Name: "boshqaruv\x01", Publisher: "O=Acme", Product: "d"},
		{Name: "prefikssiz", Publisher: "CN=Acme", Product: "e"},
	}
)

func appLockerVectors() []vAppLocker {
	cases := []vAppLocker{
		{Appx: vAppx[:2], Allowed: []hub.AllowedApp{}},
		{Appx: vAppx, Allowed: vAllowed},
		{Appx: []applocker.Package{vAppx[1]}, Allowed: vAllowed[:1]},
	}
	for i := range cases {
		cases[i].Collections = applocker.Collections(cases[i].Appx, cases[i].Allowed)
	}
	return cases
}

type vPolicy struct {
	Raw     string      `json:"raw"`
	OS      hub.OSRules `json:"os"`
	Dropped int         `json:"dropped"`
}

// policyVectors hub javobidan o'qilgan `os` qismi: yaroqsiz va 50 dan ortiq istisnolar tashlanadi.
func policyVectors(t *testing.T) []vPolicy {
	many := append([]hub.AllowedApp{}, vAllowed...)
	for i := range 60 {
		many = append(many, hub.AllowedApp{Name: "n", Publisher: "O=Acme", Product: "p" + string(rune('A'+i))})
	}
	raws := []string{
		`{"baseline":{"revision":{"org":1,"site":0},"hash":"` + vHash + `","document":{"web":{"blocked":[]},` +
			`"browser":{"managed":false,"incognito":"allowed","devTools":"allowed"},` +
			`"os":{"standardUser":true,"blockAppInstall":false,"lockWallpaper":true}}},` +
			`"extensions":{"chrome":null,"edge":null},"appBlockSuspension":null}`,
	}
	encoded, err := json.Marshal(many)
	if err != nil {
		t.Fatal(err)
	}
	raws = append(raws, `{"baseline":{"revision":{"org":2,"site":3},"hash":"`+vHash+`","document":{"web":{"blocked":[]},`+
		`"browser":{"managed":false,"incognito":"allowed","devTools":"allowed"},`+
		`"os":{"standardUser":false,"blockAppInstall":true,"lockWallpaper":false,"allowedApps":`+string(encoded)+`}}},`+
		`"extensions":{"chrome":null,"edge":null},"appBlockSuspension":null}`)
	out := make([]vPolicy, len(raws))
	for i, raw := range raws {
		p, err := hub.ParseBaselinePolicy([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		out[i] = vPolicy{Raw: raw, OS: p.OS, Dropped: p.DroppedApps}
	}
	return out
}

const vHash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

// vAppLockerSystem bo'sh mashina: hech qanday yozuv yo'q, AppIDSvc Manual va to'xtagan.
type vAppLockerSystem struct {
	inst    []applocker.Instance
	start   uint32
	running bool
}

func (s *vAppLockerSystem) Build() (int, error)         { return 22631, nil }
func (s *vAppLockerSystem) DomainJoined() (bool, error) { return false, nil }
func (s *vAppLockerSystem) SrpV2Rules() (bool, error)   { return false, nil }
func (s *vAppLockerSystem) Instances() ([]applocker.Instance, error) {
	return s.inst, nil
}
func (s *vAppLockerSystem) Write(id, policy string) error {
	class := map[string]string{
		"EXE": "MDM_AppLocker_ApplicationLaunchRestrictions01_EXE03", "MSI": "MDM_AppLocker_MSI03",
		"Script": "MDM_AppLocker_Script03", "StoreApps": "MDM_AppLocker_ApplicationLaunchRestrictions01_StoreApps03",
	}[id]
	s.inst = append(s.inst, applocker.Instance{Class: class, ParentID: applocker.ParentID, InstanceID: id, Policy: policy})
	return nil
}
func (s *vAppLockerSystem) RemoveOurs() error         { s.inst = nil; return nil }
func (s *vAppLockerSystem) PolicyFiles() (int, error) { return len(s.inst), nil }
func (s *vAppLockerSystem) Packages() ([]applocker.Package, error) {
	return vAppx, nil
}
func (s *vAppLockerSystem) Service() (uint32, bool, error)    { return s.start, s.running, nil }
func (s *vAppLockerSystem) StartService() error               { s.start, s.running = 2, true; return nil }
func (s *vAppLockerSystem) RestoreService(start uint32) error { s.start = start; return nil }

// osSamples Go yozgan AppLocker jurnali, paketlar ro'yxati, os-state.json va oboi qulfi jurnali.
func osSamples(t *testing.T, dir string, out map[string][]byte) {
	block := applocker.New(&vAppLockerSystem{start: 3}, filepath.Join(dir, "applocker-journal.json"),
		filepath.Join(dir, "appx-snapshot.json"), func() time.Time { return time.Unix(0, 0) })
	if res, _ := block.Apply(vAllowed); res.State != hub.RuleApplied {
		t.Fatalf("AppLocker namunasi qo'llanmadi: %+v", res)
	}
	reg := vRegistry{`HKU\` + sidA + `\Software\Microsoft\Windows\CurrentVersion\Policies\ActiveDesktop\NoChangingWallPaper`: 0}
	var state []byte
	engine := osrules.NewEngine(osrules.Deps{
		Wallpaper: osrules.NewWallpaper(reg, dir),
		LoadState: func() ([]byte, error) { return nil, nil },
		SaveState: func(raw []byte) error { state = raw; return nil },
	})
	rules, _ := engine.Apply(hub.OSRules{LockWallpaper: true}, &hub.ConsoleUser{SID: sidA, Name: `PC\o'quvchi`}, false)
	if rules["os.lockWallpaper"].State != hub.RuleApplied {
		t.Fatalf("oboi namunasi qo'llanmadi: %+v", rules)
	}
	for _, name := range []string{"applocker-journal.json", "appx-snapshot.json", "wallpaper-" + sidA + ".json"} {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		out[name] = raw
	}
	out["os-state.json"] = state
}
