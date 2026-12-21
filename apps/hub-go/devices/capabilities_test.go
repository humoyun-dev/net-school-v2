package devices

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

const now = int64(1_800_000_000_000)

func at(offsetMS int64) *time.Time {
	t := time.UnixMilli(now + offsetMS)
	return &t
}

func helperJSON(hook, policy, guard, cad, companion string) []byte {
	return fmt.Appendf(nil, `{"cad": %q, "hook": %q, "policy": %q, "version": "1.2.3", "meshAgent": "running", "companion": %q, "processGuard": %q}`,
		cad, hook, policy, companion, guard)
}

// jsonb matni: kalitlar uzunlik bo‘yicha tartiblangan.
func report(os, overlay string) any {
	v, err := jsonord.Parse([]byte(`{"os": "` + os + `", "architecture": "x64", "capabilities": {"remote.desktop": {"state": "requires_permission", "reason": "permission_required"},
		"classroom.overlay": ` + overlay + `, "classroom.message": {"state": "available", "provider": "companion"}}, "desktopSession": "windows", "protocolVersion": 1}`))
	if err != nil {
		panic(err)
	}
	return v
}

func effective(rep any, helper []byte, helperAt *time.Time, locked bool) string {
	out, err := jsonord.Marshal(Effective(rep, helper, helperAt, locked, now))
	if err != nil {
		panic(err)
	}
	return string(out)
}

// Kutilgan baytlar Nest effectiveCapabilities natijasidan (kalit tartibi ETag’ga kiradi).
func TestEffectiveWindowsHard(t *testing.T) {
	rep := report("windows", `{"state": "available", "reason": "x", "enforcement": "soft"}`)
	want := `{"os":"windows","architecture":"x64","capabilities":{"remote.desktop":{"state":"requires_permission","reason":"permission_required"},` +
		`"classroom.overlay":{"state":"available","enforcement":"hard"},"classroom.message":{"state":"available","provider":"companion"},` +
		`"classroom.sas_block":{"state":"available"}},"desktopSession":"windows","protocolVersion":1}`
	if got := effective(rep, helperJSON("off", "off", "off", "off", "running"), at(0), false); got != want {
		t.Fatalf("\n got  %s\n want %s", got, want)
	}
	// Kirish obyekti o‘zgarmaydi (Nest nusxa bilan ishlaydi).
	if again := effective(rep, helperJSON("off", "off", "off", "off", "running"), at(0), false); again != want {
		t.Fatalf("ikkinchi chaqiruv: %s", again)
	}
}

func TestEffectiveOverlayReasons(t *testing.T) {
	soft := `{"state": "available", "enforcement": "soft"}`
	cases := []struct {
		name, os, overlay string
		helper            []byte
		helperAt          *time.Time
		locked            bool
		want              string // classroom.overlay
	}{
		{"hook failed, not locked", "windows", soft, helperJSON("failed", "off", "off", "off", "running"), at(0), false,
			`{"state":"available","enforcement":"soft","reason":"hook_failed"}`},
		{"locked, policy not active", "windows", soft, helperJSON("active", "off", "active", "off", "running"), at(0), true,
			`{"state":"available","enforcement":"soft","reason":"policy_failed"}`},
		{"locked, guard not active", "windows", soft, helperJSON("active", "active", "off", "off", "running"), at(0), true,
			`{"state":"available","enforcement":"soft","reason":"process_guard_failed"}`},
		{"locked, companion down", "windows", soft, helperJSON("active", "active", "active", "off", "no_session"), at(0), true,
			`{"state":"available","enforcement":"soft","reason":"companion_down"}`},
		{"locked all active", "windows", soft, helperJSON("active", "active", "active", "off", "running"), at(0), true,
			`{"state":"available","enforcement":"hard"}`},
		{"non-windows helper", "linux", soft, helperJSON("active", "active", "active", "off", "running"), at(0), true,
			`{"state":"available","enforcement":"soft","reason":"hard_lock_unsupported"}`},
		{"helper missing, hard downgraded", "windows", `{"state": "available", "enforcement": "hard"}`, nil, nil, false,
			`{"state":"available","enforcement":"soft","reason":"helper_missing"}`},
		{"helper stale = missing", "windows", `{"state": "available", "enforcement": "hard"}`, helperJSON("active", "active", "active", "off", "running"), at(-90_001), false,
			`{"state":"available","enforcement":"soft","reason":"helper_missing"}`},
		{"helper at the freshness boundary", "windows", soft, helperJSON("off", "off", "off", "off", "running"), at(-90_000), false,
			`{"state":"available","enforcement":"hard"}`},
		{"helper missing, soft keeps entry", "windows", `{"state": "available", "reason": "r", "enforcement": "soft"}`, nil, nil, false,
			`{"state":"available","reason":"r","enforcement":"soft"}`},
		{"unavailable entry untouched", "windows", `{"state": "unsupported", "reason": "r"}`, helperJSON("failed", "off", "off", "off", "running"), at(0), false,
			`{"state":"unsupported","reason":"r"}`},
		{"invalid helper = missing", "windows", `{"state": "available", "enforcement": "hard"}`, []byte(`{"version": "1", "hook": "bad"}`), at(0), false,
			`{"state":"available","enforcement":"soft","reason":"helper_missing"}`},
	}
	for _, c := range cases {
		got := effective(report(c.os, c.overlay), c.helper, c.helperAt, c.locked)
		key := `"classroom.overlay":`
		i := strings.Index(got, key)
		if i < 0 || !strings.HasPrefix(got[i+len(key):], c.want) {
			t.Errorf("%s:\n got  %s\n want %s", c.name, got, c.want)
		}
	}
}

func TestSasBlockStates(t *testing.T) {
	for cad, want := range map[string]string{"blocked": `{"state":"available"}`, "off": `{"state":"available"}`,
		"unavailable": `{"state":"unsupported","reason":"edition"}`, "failed": `{"state":"unsupported","reason":"failed"}`} {
		got := effective(report("windows", `{"state": "available"}`), helperJSON("off", "off", "off", cad, "running"), at(0), false)
		if !strings.HasSuffix(got, `"classroom.sas_block":`+want+`},"desktopSession":"windows","protocolVersion":1}`) {
			t.Errorf("%s: %s", cad, got)
		}
	}
	if got := effective(report("windows", `{"state": "available"}`), nil, nil, false); !strings.Contains(got, `"classroom.sas_block":{"state":"unsupported","reason":"helper_missing"}`) {
		t.Errorf("helper yo‘q: %s", got)
	}
	// Windows bo‘lmasa kalit olib tashlanadi (Companion yuborgan bo‘lsa ham).
	rep, _ := jsonord.Parse([]byte(`{"os": "linux", "capabilities": {"classroom.sas_block": {"state": "available"}}}`))
	if got := effective(rep, nil, nil, false); got != `{"os":"linux","capabilities":{}}` {
		t.Errorf("linux: %s", got)
	}
}

// 64 chegarasi: Companion’ning `classroom.*` bo‘lmagan kalitlari tartiblangan ro‘yxat oxiridan tashlanadi.
func TestMakeRoomDropsLastSortedForeignKeys(t *testing.T) {
	caps := jsonord.NewObj()
	caps.Set("classroom.overlay", jsonord.NewObj())
	for i := range 63 {
		caps.Set(fmt.Sprintf("zz.k%c%c", 'a'+i/26, 'a'+i%26), "v")
	}
	if !makeRoom(caps, 1) || caps.Len() != 63 || caps.Has("zz.kck") || !caps.Has("zz.kcj") {
		t.Fatalf("eng katta begona kalit (zz.kck) tashlanishi kerak, len %d", caps.Len())
	}
	only := jsonord.NewObj()
	for i := range 64 {
		only.Set(fmt.Sprintf("classroom.k%c%c", 'a'+i/26, 'a'+i%26), "v")
	}
	if makeRoom(only, 1) {
		t.Fatal("classroom.* kalitlari tashlanmaydi")
	}
}

func TestParseHelper(t *testing.T) {
	ok := helperJSON("off", "active", "failed", "blocked", "restarting")
	if h := ParseHelper(ok); h == nil || h.Version != "1.2.3" || h.ProcessGuard != "failed" || h.Companion != "restarting" {
		t.Fatalf("%+v", h)
	}
	for name, raw := range map[string]string{"null": `null`, "array": `[]`, "no version": `{"hook":"off","policy":"off","processGuard":"off","cad":"off","companion":"running","meshAgent":"running"}`,
		"empty version":  `{"version":"","hook":"off","policy":"off","processGuard":"off","cad":"off","companion":"running","meshAgent":"running"}`,
		"bad cad":        `{"version":"1","hook":"off","policy":"off","processGuard":"off","cad":"x","companion":"running","meshAgent":"running"}`,
		"bad meshAgent":  `{"version":"1","hook":"off","policy":"off","processGuard":"off","cad":"off","companion":"running","meshAgent":"x"}`,
		"number version": `{"version":1,"hook":"off","policy":"off","processGuard":"off","cad":"off","companion":"running","meshAgent":"running"}`,
		"long version":   `{"version":"` + strings.Repeat("x", 65) + `","hook":"off","policy":"off","processGuard":"off","cad":"off","companion":"running","meshAgent":"running"}`} {
		if ParseHelper([]byte(raw)) != nil {
			t.Errorf("%s rad etilishi kerak", name)
		}
	}
	// features va inventory yaroqsiz bo‘lsa ham holat qabul qilinadi (`.catch(undefined)`).
	if ParseHelper([]byte(`{"version":"1","features":"x","inventory":5,"hook":"off","policy":"off","processGuard":"off","cad":"off","companion":"running","meshAgent":"running"}`)) == nil {
		t.Error("features/inventory yaroqsiz bo‘lsa ham qabul")
	}
	if ParseHelper(nil) != nil {
		t.Error("NULL ustun")
	}
}
