package policy

import (
	"regexp"
	"slices"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// layerDoc qatlam hujjati: bazaviy (Baseline) yoki dars (LessonMode).
type layerDoc struct {
	baseline   *Effective
	lessonMode string
}

// activeRules domain `activeRules(layer, doc, reporter)`: xabar beruvchi shu qatlam hujjatida qaysi faol qoidalar uchun javob beradi.
func activeRules(layer string, doc layerDoc, reporter string) []string {
	rules := []string{}
	if layer == "lesson" {
		if reporter == "helper" && doc.lessonMode != "off" {
			rules = append(rules, "web.lesson")
		}
		return rules
	}
	// Veb qoidalari brauzer siyosati orqali helper’da (Chrome/Edge URLBlocklist); Companion bazaviy qoidalarga javob bermaydi.
	if reporter == "companion" {
		return rules
	}
	b := doc.baseline
	if len(b.Web.Blocked) > 0 {
		rules = append(rules, "web.blocked")
	}
	if b.Browser.Managed {
		rules = append(rules, "browser.managed", "browser.onlyManaged")
	}
	if b.Browser.Incognito == "disabled" {
		rules = append(rules, "browser.incognito")
	}
	if b.Browser.DevTools == "disabled" {
		rules = append(rules, "browser.devTools")
	}
	if b.OS.StandardUser {
		rules = append(rules, "os.standardUser")
	}
	if b.OS.BlockAppInstall {
		rules = append(rules, "os.blockAppInstall")
	}
	if b.OS.LockWallpaper {
		rules = append(rules, "os.lockWallpaper")
	}
	return rules
}

// expectedRules policy-delivery.service.ts `expectedRules`: helper kutiladigan qoidalarni helper’siz qurilmada Companion receipt’i hal
// qiladi (kengaytma ularni halol `unsupported` deb yuboradi).
func expectedRules(layer string, doc layerDoc, reporter string, noHelper bool) []string {
	if !noHelper {
		return activeRules(layer, doc, reporter)
	}
	if reporter == "helper" {
		return []string{}
	}
	return append(activeRules(layer, doc, "companion"), activeRules(layer, doc, "helper")...)
}

// ruleState `rules[key]?.state` (jsonb’dan o‘qilgan receipt qoidalari).
func ruleState(rules *jsonord.Obj, key string) string {
	entry, _ := rules.Get(key).(*jsonord.Obj)
	if entry == nil {
		return ""
	}
	state, _ := entry.Get("state").(string)
	return state
}

// receiptStatus domain `receiptStatus(expected, rules)`: `unsupported` qo‘llangan hisoblanmaydi.
func receiptStatus(expected []string, rules *jsonord.Obj) string {
	if len(expected) == 0 {
		return "applied"
	}
	applied := 0
	for _, key := range expected {
		if rules != nil && ruleState(rules, key) == "applied" {
			applied++
		}
	}
	switch {
	case applied == len(expected):
		return "applied"
	case applied == 0:
		return "failed"
	}
	return "partial"
}

// worst policy-delivery.service.ts `worst`: failed > partial > pending > applied.
func worst(list ...string) string {
	for _, s := range []string{"failed", "partial", "pending", "applied"} {
		if slices.Contains(list, s) {
			return s
		}
	}
	return "applied"
}

var codePattern = regexp.MustCompile(`^[a-z_]{1,64}$`)
