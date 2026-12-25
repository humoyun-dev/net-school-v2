// Package devices qurilmalar ro‘yxati (apps/api/src/modules/devices/devices.service.ts, enforcement.ts).
package devices

import (
	"encoding/json"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

const (
	// HelperStatusFreshMS helper hisoboti shu muddatdan eski bo‘lsa unga tayanilmaydi (enforcement.ts HELPER_STATUS_FRESH_MS).
	HelperStatusFreshMS = 90_000
	// maxCapabilities contracts MAX_CAPABILITIES.
	maxCapabilities = 64
)

// Helper helperStatusSchema ning hub ishlatadigan qismi. features va inventory `.catch(undefined)` bo‘lgani uchun o‘qilmaydi.
type Helper struct{ Version, Hook, Policy, ProcessGuard, CAD, Companion, MeshAgent, IP string }

// ParseHelper helperStatusSchema.safeParse: yaroqsiz yoki yo‘q holat nil.
func ParseHelper(raw []byte) *Helper {
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return nil
	}
	str := func(key string, allowed ...string) (string, bool) {
		var s string
		if len(m[key]) == 0 || m[key][0] != '"' || json.Unmarshal(m[key], &s) != nil {
			return "", false
		}
		return s, len(allowed) == 0 || slices.Contains(allowed, s)
	}
	component := []string{"active", "off", "failed"}
	var h Helper
	var ok [7]bool
	h.Version, ok[0] = str("version")
	h.Hook, ok[1] = str("hook", component...)
	h.Policy, ok[2] = str("policy", component...)
	h.ProcessGuard, ok[3] = str("processGuard", component...)
	h.CAD, ok[4] = str("cad", "blocked", "unavailable", "failed", "off")
	h.Companion, ok[5] = str("companion", "running", "restarting", "no_session")
	h.MeshAgent, ok[6] = str("meshAgent", "running", "restarted", "stopped")
	if n := utf8.RuneCountInString(h.Version); n < 1 || n > 64 || slices.Contains(ok[:], false) {
		return nil
	}
	if ip, ok := str("ip"); ok && ipPattern.MatchString(ip) {
		h.IP = ip
	}
	return &h
}

// Effective panelga ko‘rsatiladigan capability’lar (enforcement.ts effectiveCapabilities): Companion hisoboti + helper holati
// va hub bloklash holatidan hisoblangan daraja. report jsonord.Parse natijasi; nil bo‘lsa nil (JSON null). report o‘zgarmaydi.
func Effective(report any, helperRaw []byte, helperAt *time.Time, locked bool, nowMS int64) any {
	rep, ok := report.(*jsonord.Obj)
	if !ok {
		return report
	}
	fresh := helperAt != nil && nowMS-helperAt.UnixMilli() <= HelperStatusFreshMS
	var helper *Helper
	if fresh {
		helper = ParseHelper(helperRaw)
	}
	caps := jsonord.NewObj()
	if c, ok := rep.Get("capabilities").(*jsonord.Obj); ok {
		caps = c.Clone()
	}
	windows := rep.Get("os") == "windows"
	if current, ok := caps.Get("classroom.overlay").(*jsonord.Obj); ok {
		caps.Set("classroom.overlay", overlay(current, helper, locked, windows))
	}
	// Bu kalit faqat hub’niki (Companion yuborgani hisobga olinmaydi). Klaviatura filtri faqat Windows’da.
	caps.Delete("classroom.sas_block")
	if windows && makeRoom(caps, 1) {
		caps.Set("classroom.sas_block", sasBlock(helper))
	}
	out := rep.Clone()
	out.Set("capabilities", caps)
	return out
}

// overlay overlay darajasi (enforcement.ts overlay): izohlar shu yerda ko‘chirilmagan, manba izohiga qarang.
func overlay(entry *jsonord.Obj, helper *Helper, locked, windows bool) *jsonord.Obj {
	if entry.Get("state") != "available" {
		return entry
	}
	rest := entry.Clone()
	rest.Delete("reason")
	soft := func(reason string) *jsonord.Obj {
		rest.Set("enforcement", "soft")
		rest.Set("reason", reason)
		return rest
	}
	if helper != nil {
		if !windows {
			return soft("hard_lock_unsupported")
		}
		components := [][2]string{{helper.Hook, "hook_failed"}, {helper.Policy, "policy_failed"}, {helper.ProcessGuard, "process_guard_failed"}}
		for _, c := range components {
			if locked && c[0] != "active" || !locked && c[0] == "failed" {
				return soft(c[1])
			}
		}
		if locked && helper.Companion != "running" {
			return soft("companion_down")
		}
		rest.Set("enforcement", "hard")
		return rest
	}
	if entry.Get("enforcement") == "hard" {
		return soft("helper_missing")
	}
	return entry
}

// sasBlock Ctrl+Alt+Del ekranini to‘sish (Keyboard Filter, faqat Education/Enterprise/IoT).
func sasBlock(helper *Helper) *jsonord.Obj {
	entry := func(state, reason string) *jsonord.Obj {
		o := jsonord.NewObj()
		o.Set("state", state)
		if reason != "" {
			o.Set("reason", reason)
		}
		return o
	}
	if helper == nil {
		return entry("unsupported", "helper_missing")
	}
	switch helper.CAD {
	case "unavailable":
		return entry("unsupported", "edition")
	case "failed":
		return entry("unsupported", "failed")
	}
	return entry("available", "")
}

// makeRoom hub qo‘shadigan kalitlar uchun joy: Companion’ning `classroom.*` bo‘lmagan kalitlari tartiblangan ro‘yxat oxiridan
// tashlanadi, natija maxCapabilities dan oshmaydi.
func makeRoom(caps *jsonord.Obj, needed int) bool {
	var droppable []string
	for _, k := range caps.Keys() {
		if !strings.HasPrefix(k, "classroom.") {
			droppable = append(droppable, k)
		}
	}
	sort.Strings(droppable) // kalitlar regex bilan ASCII: bayt tartibi JS tartibiga teng
	for caps.Len()+needed > maxCapabilities {
		if len(droppable) == 0 {
			return false
		}
		caps.Delete(droppable[len(droppable)-1])
		droppable = droppable[:len(droppable)-1]
	}
	return true
}
