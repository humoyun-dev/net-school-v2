package devices

import (
	"encoding/json"
	"regexp"
	"slices"
	"sort"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

var (
	capabilityKey = regexp.MustCompile(`^[a-z]+(_[a-z]+)*(\.[a-z]+(_[a-z]+)*)+$`)
	ipPattern     = regexp.MustCompile(`^[0-9a-fA-F.:]{2,45}$`)
	sidPattern    = regexp.MustCompile(`^(S-1-[0-9-]{1,180}|uid:[0-9]{1,10})$`)
)

// object JSON obyekti (`z.object`): null, massiv va boshqa tur rad etiladi.
func object(raw json.RawMessage) (httpx.Body, bool) {
	var b httpx.Body
	return b, len(raw) > 0 && raw[0] == '{' && json.Unmarshal(raw, &b) == nil && b != nil
}

// enum `z.enum(...)`: kalit bor va qiymati ro‘yxatdagi satr.
func enum(b httpx.Body, key string, allowed ...string) (string, bool) {
	s, ok := b.Str(key)
	return s, ok && slices.Contains(allowed, s)
}

// maxText `z.string().max(max)` (kod nuqtalarida).
func maxText(raw json.RawMessage, min, max int) (string, bool) {
	s, ok := httpx.Body{"v": raw}.Str("v")
	n := utf8.RuneCountInString(s)
	return s, ok && n >= min && n <= max
}

// strings `z.array(z.string().min(min).max(max)).max(items)`.
func textList(raw json.RawMessage, min, max, items int) ([]any, bool) {
	var list []json.RawMessage
	if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &list) != nil || len(list) > items {
		return nil, false
	}
	out := make([]any, 0, len(list))
	for _, item := range list {
		s, ok := maxText(item, min, max)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

// ParseReport `capabilityReportSchema` (zod chiqishi): noma’lum yuqori kalitlar tashlanadi, capability yozuvi qat’iy.
// Natija bazaga shu ko‘rinishda yoziladi (jsonb kalit tartibini o‘zi belgilaydi).
func ParseReport(raw json.RawMessage) (*jsonord.Obj, bool) {
	b, ok := object(raw)
	if !ok {
		return nil, false
	}
	out := jsonord.NewObj()
	if v, ok := httpx.Int(b["protocolVersion"]); !ok || v != 1 {
		return nil, false
	}
	out.Set("protocolVersion", float64(1))
	osName, ok := enum(b, "os", "windows", "macos", "linux", "chromeos", "android", "ios", "ipados", "other")
	if !ok {
		return nil, false
	}
	out.Set("os", osName)
	arch, ok := b.Text("architecture", 1, 1<<30)
	if !ok {
		return nil, false
	}
	out.Set("architecture", arch)
	if string(b["desktopSession"]) == "null" {
		out.Set("desktopSession", nil)
	} else if session, ok := enum(b, "desktopSession", "x11", "wayland", "windows", "macos", "none"); ok {
		out.Set("desktopSession", session)
	} else {
		return nil, false
	}
	entries, ok := object(b["capabilities"])
	if !ok || len(entries) > maxCapabilities {
		return nil, false
	}
	names := make([]string, 0, len(entries))
	for name := range entries {
		names = append(names, name)
	}
	sort.Strings(names)
	caps := jsonord.NewObj()
	for _, name := range names {
		entry, ok := object(entries[name])
		if !ok || !capabilityKey.MatchString(name) || !entry.Within("state", "provider", "reason", "enforcement") {
			return nil, false
		}
		c := jsonord.NewObj()
		state, ok := enum(entry, "state", "available", "requires_permission", "requires_setup", "unsupported", "degraded")
		if !ok {
			return nil, false
		}
		c.Set("state", state)
		for _, key := range []string{"provider", "reason"} {
			if _, present := entry[key]; present {
				s, ok := entry.Str(key)
				if !ok {
					return nil, false
				}
				c.Set(key, s)
			}
		}
		if _, present := entry["enforcement"]; present {
			e, ok := enum(entry, "enforcement", "soft", "hard")
			if !ok {
				return nil, false
			}
			c.Set("enforcement", e)
		}
		caps.Set(name, c)
	}
	out.Set("capabilities", caps)
	return out, true
}

// ParseHelperStatus `helperStatusSchema` (zod chiqishi): noma’lum kalitlar har darajada tashlanadi, yaroqsiz `features` va
// `inventory` (`.catch(undefined)`) butun hisobotni rad etmaydi, faqat o‘zi tushib qoladi.
func ParseHelperStatus(raw json.RawMessage) (*jsonord.Obj, bool) {
	b, ok := object(raw)
	if !ok {
		return nil, false
	}
	out := jsonord.NewObj()
	version, ok := b.Text("version", 1, 64)
	if !ok {
		return nil, false
	}
	out.Set("version", version)
	if features, ok := textList(b["features"], 0, 32, 20); ok {
		out.Set("features", features)
	}
	component := []string{"active", "off", "failed"}
	for _, f := range []struct {
		key     string
		allowed []string
	}{
		{"hook", component}, {"policy", component}, {"processGuard", component},
		{"cad", []string{"blocked", "unavailable", "failed", "off"}},
		{"companion", []string{"running", "restarting", "no_session"}},
		{"meshAgent", []string{"running", "restarted", "stopped"}},
	} {
		v, ok := enum(b, f.key, f.allowed...)
		if !ok {
			return nil, false
		}
		out.Set(f.key, v)
	}
	if inventory, ok := parseInventory(b["inventory"]); ok {
		out.Set("inventory", inventory)
	}
	if ip, ok := b.Str("ip"); ok && ipPattern.MatchString(ip) {
		out.Set("ip", ip)
	}
	return out, true
}

// parseInventory `helperInventorySchema`.
func parseInventory(raw json.RawMessage) (*jsonord.Obj, bool) {
	b, ok := object(raw)
	if !ok {
		return nil, false
	}
	var admins []json.RawMessage
	if r := b["admins"]; len(r) == 0 || r[0] != '[' || json.Unmarshal(r, &admins) != nil || len(admins) > 100 {
		return nil, false
	}
	members := make([]any, 0, len(admins))
	for _, item := range admins {
		a, ok := object(item)
		if !ok {
			return nil, false
		}
		m := jsonord.NewObj()
		sid, ok := a.Str("sid")
		if !ok || !sidPattern.MatchString(sid) {
			return nil, false
		}
		m.Set("sid", sid)
		name, ok := a.Text("name", 1, 256)
		kind, ok2 := enum(a, "kind", "local", "domain", "group")
		enabled, ok3 := a.Bool("enabled")
		builtin, ok4 := a.Bool("builtin")
		if !ok || !ok2 || !ok3 || !ok4 {
			return nil, false
		}
		m.Set("name", name)
		m.Set("kind", kind)
		m.Set("enabled", enabled)
		m.Set("builtin", builtin)
		members = append(members, m)
	}
	out := jsonord.NewObj()
	out.Set("admins", members)
	if string(b["consoleUser"]) == "null" {
		out.Set("consoleUser", nil)
	} else {
		u, ok := object(b["consoleUser"])
		if !ok {
			return nil, false
		}
		sid, ok := u.Str("sid")
		name, ok2 := u.Text("name", 0, 256)
		admin, ok3 := u.Bool("admin")
		if !ok || !ok2 || !ok3 {
			return nil, false
		}
		user := jsonord.NewObj()
		user.Set("sid", sid)
		user.Set("name", name)
		user.Set("admin", admin)
		out.Set("consoleUser", user)
	}
	joined, ok := b.Bool("domainJoined")
	edition, ok2 := b.Text("edition", 0, 64)
	build, ok3 := httpx.Int(b["build"])
	if !ok || !ok2 || !ok3 || build < 0 {
		return nil, false
	}
	out.Set("domainJoined", joined)
	out.Set("edition", edition)
	out.Set("build", float64(build))
	if _, present := b["demoted"]; present {
		demoted, ok := textList(b["demoted"], 1, 256, 100)
		if !ok {
			return nil, false
		}
		out.Set("demoted", demoted)
	}
	return out, true
}

// changedKeys presence.service.ts `changedKeys`: o‘zgargan yuqori maydonlar va capability kalitlari, tartiblangan.
// canonical(undefined) "null" bo‘lgani uchun yo‘q maydon null bilan teng hisoblanadi.
func changedKeys(before, after *jsonord.Obj) ([]string, error) {
	get := func(o *jsonord.Obj, key string) any {
		if o == nil {
			return nil
		}
		return o.Get(key)
	}
	changed := map[string]bool{}
	same := func(a, b any) (bool, error) {
		x, err := canonjson.Canonical(a)
		if err != nil {
			return false, err
		}
		y, err := canonjson.Canonical(b)
		return x == y, err
	}
	for _, field := range []string{"protocolVersion", "os", "architecture", "desktopSession"} {
		eq, err := same(get(before, field), get(after, field))
		if err != nil {
			return nil, err
		}
		if !eq {
			changed[field] = true
		}
	}
	beforeCaps, _ := get(before, "capabilities").(*jsonord.Obj)
	afterCaps, _ := get(after, "capabilities").(*jsonord.Obj)
	var names []string
	if beforeCaps != nil {
		names = beforeCaps.Keys()
	}
	if afterCaps != nil {
		names = append(names, afterCaps.Keys()...)
	}
	for _, name := range names {
		eq, err := same(get(beforeCaps, name), get(afterCaps, name))
		if err != nil {
			return nil, err
		}
		if !eq {
			changed[name] = true
		}
	}
	out := make([]string, 0, len(changed))
	for k := range changed {
		out = append(out, k)
	}
	sort.Strings(out) // kalitlar ASCII: bayt tartibi JS sort() tartibiga teng
	return out, nil
}
