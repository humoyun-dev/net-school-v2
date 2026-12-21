// Package audit audit_events yozuvchisi (apps/api/src/modules/audit/audit.writer.ts ning Go ko‘rinishi).
package audit

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
)

// MaxDetailsBytes details JSON’ining chegarasi; oshsa {"truncated":true} yoziladi.
const MaxDetailsBytes = 4096

// Entry bitta audit yozuvi. Result: allowed, denied, failed yoki succeeded (DB check bilan tekshiriladi).
// OrganizationID faqat auth.* va device.claim yozuvlarida nil bo‘lishi mumkin.
type Entry struct {
	OrganizationID, SiteID, ActorUserID *string
	Action, TargetType, TargetID        string
	Result                              string
	Details                             map[string]any
}

// Target audit yozuvidagi nishon (Nest AuditTarget).
type Target struct{ TargetType, TargetID string }

// Execer *sql.Tx (mutatsiya bilan birga commit) yoki *sql.DB (Nest `this.db`: alohida avtomatik commit) bo‘lishi mumkin.
type Execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// Write yozuvni chaqiruvchining tranzaksiyasida qo‘shadi: mutatsiya bilan birga commit yoki rollback bo‘ladi.
func Write(ctx context.Context, tx Execer, e Entry, correlationID string) error {
	details, err := detailsJSON(e.Details)
	if err != nil {
		return err
	}
	// NULLIF: bo‘sh target_type/target_id ataylab NULL yoziladi (Nest bo‘sh satrni `''` qilib saqlaydi, faqat `?siteId=` kabi nodir rad etishda farq qiladi).
	_, err = tx.ExecContext(ctx, `
		INSERT INTO audit_events (organization_id, site_id, actor_user_id, action, target_type, target_id, result, correlation_id, details)
		VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), $7, $8, $9::jsonb)`,
		e.OrganizationID, e.SiteID, e.ActorUserID, e.Action, e.TargetType, e.TargetID, e.Result, correlationID, string(details))
	return err
}

// detailsJSON maxfiy kalitlarni (ichki obyektlarda ham) olib tashlaydi va hajm chegarasini qo‘llaydi.
// Hajm JSON.stringify baytlari bilan o‘lchanadi (Go’ning HTML escape’i bilan emas).
func detailsJSON(details map[string]any) ([]byte, error) {
	raw, err := json.Marshal(details)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var generic any
	if err := decoder.Decode(&generic); err != nil {
		return nil, err
	}
	if generic == nil {
		generic = map[string]any{}
	}
	generic = scrub(generic)
	size, err := canonjson.Canonical(generic)
	if err != nil {
		return nil, err
	}
	if len(size) > MaxDetailsBytes {
		return []byte(`{"truncated":true}`), nil
	}
	return json.Marshal(generic)
}

func scrub(value any) any {
	switch v := value.(type) {
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = scrub(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, inner := range v {
			if !secretKey(key) {
				out[key] = scrub(inner)
			}
		}
		return out
	}
	return value
}

// secretKey Nest’dagi /password|token|cookie|secret/i; faqat ASCII harflar katta-kichikka befarq (JS kabi).
func secretKey(key string) bool {
	lower := strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, key)
	return strings.Contains(lower, "password") || strings.Contains(lower, "token") ||
		strings.Contains(lower, "cookie") || strings.Contains(lower, "secret")
}
