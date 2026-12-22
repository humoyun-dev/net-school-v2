package accounts

import (
	"encoding/json"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
)

// Input `createAccountActionRequestSchema` / `previewAccountActionRequestSchema` zod chiqishi (nomlar qirqilgan).
type Input struct {
	Type     string
	Scope    power.Scope
	Accounts []string
	Confirm  *int
}

// values idempotentlik hash’i uchun zod chiqishi obyekti.
func (in Input) values() map[string]any {
	out := map[string]any{"type": in.Type, "scope": in.Scope.Request(), "accounts": in.Accounts}
	if in.Confirm != nil {
		out["confirmDeviceCount"] = *in.Confirm
	}
	return out
}

// localName `localAccountNameSchema`: qirqilgan 1–104 belgi, domen ajratgichi va boshqaruv belgisiz.
// JSON’dagi yolg‘iz surrogat Go’da U+FFFD bo‘lib keladi — Nest uni `\p{Cs}` bilan rad etadi, biz ham rad etamiz.
func localName(raw json.RawMessage) (string, bool) {
	s, ok := httpx.Body{"v": raw}.Str("v")
	s = httpx.JSTrim(s)
	n := utf8.RuneCountInString(s)
	if !ok || n < 1 || n > 104 {
		return "", false
	}
	return s, !strings.ContainsFunc(s, func(r rune) bool {
		return r == '\\' || r == '/' || r == '@' || r == utf8.RuneError || unicode.IsControl(r)
	})
}

// list JSON massivi (null va boshqa tur rad etiladi).
func list(raw json.RawMessage, min, max int) ([]json.RawMessage, bool) {
	var items []json.RawMessage
	ok := len(raw) > 0 && raw[0] == '[' && json.Unmarshal(raw, &items) == nil && len(items) >= min && len(items) <= max
	return items, ok
}

// parseInput qat’iy sxema; confirm=false — preview shakli.
func parseInput(b httpx.Body, confirm bool) (Input, bool) {
	var in Input
	keys := []string{"type", "scope", "accounts"}
	if confirm {
		keys = append(keys, "confirmDeviceCount")
	}
	if !b.Within(keys...) {
		return in, false
	}
	var ok bool
	if in.Type, ok = b.Str("type"); !ok || in.Type != "demote" && in.Type != "restore" {
		return in, false
	}
	if in.Scope, ok = power.ParseScope(b["scope"]); !ok {
		return in, false
	}
	items, ok := list(b["accounts"], 1, 10)
	if !ok {
		return in, false
	}
	seen := map[string]bool{}
	for _, raw := range items {
		name, ok := localName(raw)
		if !ok || seen[strings.ToLower(name)] {
			return in, false
		}
		seen[strings.ToLower(name)] = true
		in.Accounts = append(in.Accounts, name)
	}
	if raw, present := b["confirmDeviceCount"]; present {
		n, ok := httpx.Int(raw)
		if !ok || n < 0 {
			return in, false
		}
		count := int(n)
		in.Confirm = &count
	}
	return in, true
}

// Result `accountResultSchema` (kalit tartibi sxemadagidek).
type Result struct {
	Account string  `json:"account"`
	Outcome string  `json:"outcome"`
	Code    *string `json:"code,omitempty"`
}

var resultCodes = []string{"relogon_required", "already_standard", "not_local", "builtin_account", "no_other_admin",
	"account_not_found", "not_journaled", "system_error"}

// parseResults `helperAccountResultSchema`: ko‘pi bilan 10 ta qat’iy natija.
func parseResults(b httpx.Body) ([]Result, bool) {
	if !b.Exactly([]string{"results"}) {
		return nil, false
	}
	items, ok := list(b["results"], 0, 10)
	if !ok {
		return nil, false
	}
	out := []Result{}
	for _, raw := range items {
		var item httpx.Body
		if json.Unmarshal(raw, &item) != nil || item == nil || !item.Within("account", "outcome", "code") {
			return nil, false
		}
		var r Result
		if r.Account, ok = localName(item["account"]); !ok {
			return nil, false
		}
		if r.Outcome, ok = item.Str("outcome"); !ok || r.Outcome != "done" && r.Outcome != "failed" {
			return nil, false
		}
		if _, present := item["code"]; present {
			code, ok := item.Str("code")
			if !ok || !slices.Contains(resultCodes, code) {
				return nil, false
			}
			r.Code = &code
		}
		out = append(out, r)
	}
	return out, true
}
