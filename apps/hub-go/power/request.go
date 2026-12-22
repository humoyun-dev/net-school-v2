package power

import (
	"encoding/json"
	"regexp"
	"slices"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// Request createPowerActionRequest, createPowerScheduleRequest va preview birlashmasining zod chiqishi. Ixtiyoriy
// maydonlar nil bo‘lsa mijoz yubormagan (idempotentlik va preview hash’lariga faqat kelgan kalitlar kiradi).
type Request struct {
	Type         string
	Scope        Scope
	RunAt        *string // mijoz matni aynan (hash uchun)
	Rule         *Rule
	Confirm      *int
	PreviewToken *string
}

// values zod chiqishi obyekti.
func (r Request) values() map[string]any {
	out := map[string]any{"type": r.Type, "scope": r.Scope.Request()}
	if r.RunAt != nil {
		out["runAt"] = *r.RunAt
	}
	if r.Rule != nil {
		out["rule"] = *r.Rule
	}
	if r.Confirm != nil {
		out["confirmDeviceCount"] = *r.Confirm
	}
	if r.PreviewToken != nil {
		out["previewToken"] = *r.PreviewToken
	}
	return out
}

// confirmable tasdiq maydonlarisiz so‘rov: preview token aynan shu qismga bog‘lanadi.
func (r Request) confirmable() map[string]any {
	r.Confirm, r.PreviewToken = nil, nil
	return r.values()
}

// parseBase type, scope va ixtiyoriy confirmDeviceCount/previewToken.
func parseBase(b httpx.Body) (Request, bool) {
	var r Request
	var ok bool
	if r.Type, ok = b.Str("type"); !ok || !slices.Contains(types, r.Type) {
		return r, false
	}
	if r.Scope, ok = ParseScope(b["scope"]); !ok {
		return r, false
	}
	if raw, present := b["confirmDeviceCount"]; present {
		n, ok := httpx.Int(raw)
		if !ok || n < 0 {
			return r, false
		}
		count := int(n)
		r.Confirm = &count
	}
	if _, present := b["previewToken"]; present {
		token, ok := b.Str("previewToken")
		if !ok || !httpx.StrictUUID(token) {
			return r, false
		}
		r.PreviewToken = &token
	}
	return r, true
}

// parseAction `createPowerActionRequestSchema` (qat’iy); confirm=false — preview shakli (tasdiq maydonlarisiz).
func parseAction(b httpx.Body, confirm bool) (Request, bool) {
	keys := []string{"type", "scope", "runAt"}
	if confirm {
		keys = append(keys, "confirmDeviceCount", "previewToken")
	}
	if !b.Within(keys...) {
		return Request{}, false
	}
	r, ok := parseBase(b)
	if !ok {
		return r, false
	}
	if _, present := b["runAt"]; present {
		s, ok := b.Str("runAt")
		if _, valid := httpx.ParseDateTime(s); !ok || !valid {
			return r, false
		}
		r.RunAt = &s
	}
	return r, true
}

// parseSchedule `createPowerScheduleRequestSchema` (qat’iy).
func parseSchedule(b httpx.Body, confirm bool) (Request, bool) {
	keys := []string{"type", "scope", "rule"}
	if confirm {
		keys = append(keys, "confirmDeviceCount", "previewToken")
	}
	if !b.Within(keys...) {
		return Request{}, false
	}
	r, ok := parseBase(b)
	if !ok {
		return r, false
	}
	rule, ok := parseRule(b["rule"])
	r.Rule = &rule
	return r, ok
}

// parsePreview `previewPowerRequestSchema`: amal yoki jadval shakli.
func parsePreview(b httpx.Body) (Request, bool) {
	if _, schedule := b["rule"]; schedule {
		return parseSchedule(b, false)
	}
	return parseAction(b, false)
}

var timeOfDay = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

// parseRule `weeklyRuleSchema`: 1–7 takrorsiz hafta kuni, HH:MM, 64 belgigacha ma’lum vaqt zonasi.
func parseRule(raw json.RawMessage) (Rule, bool) {
	var rule Rule
	var b httpx.Body
	if json.Unmarshal(raw, &b) != nil || !b.Exactly([]string{"daysOfWeek", "timeOfDay", "timezone"}) {
		return rule, false
	}
	var days []json.RawMessage
	if d := b["daysOfWeek"]; len(d) == 0 || d[0] != '[' || json.Unmarshal(d, &days) != nil || len(days) < 1 || len(days) > 7 {
		return rule, false
	}
	for _, item := range days {
		n, ok := httpx.Int(item)
		if !ok || n < 1 || n > 7 || slices.Contains(rule.DaysOfWeek, int(n)) {
			return rule, false
		}
		rule.DaysOfWeek = append(rule.DaysOfWeek, int(n))
	}
	var ok bool
	if rule.TimeOfDay, ok = b.Str("timeOfDay"); !ok || !timeOfDay.MatchString(rule.TimeOfDay) {
		return rule, false
	}
	if rule.Timezone, ok = b.Str("timezone"); !ok || utf8.RuneCountInString(rule.Timezone) > 64 {
		return rule, false
	}
	_, ok = LoadZone(rule.Timezone)
	return rule, ok
}

// update `updatePowerScheduleRequestSchema`: enabled va/yoki rule.
type update struct {
	Enabled *bool
	Rule    *Rule
}

func parseUpdate(b httpx.Body) (update, bool) {
	var u update
	if !b.Within("enabled", "rule") || len(b) == 0 {
		return u, false
	}
	if _, present := b["enabled"]; present {
		v, ok := b.Bool("enabled")
		if !ok {
			return u, false
		}
		u.Enabled = &v
	}
	if raw, present := b["rule"]; present {
		rule, ok := parseRule(raw)
		if !ok {
			return u, false
		}
		u.Rule = &rule
	}
	return u, true
}
