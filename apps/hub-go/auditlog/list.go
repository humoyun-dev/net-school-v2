// Package auditlog audit hodisalarini o‘qish: GET /audit-events (apps/api/src/modules/audit/audit.controller.ts).
// Yozish audit paketida; u yerdan httpx’ni import qilib bo‘lmaydi (httpx audit’ni import qiladi).
package auditlog

import (
	"context"
	"database/sql"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

// Event maydon tartibi Nest javobidagidek (ETag shunga bog‘liq).
type Event struct {
	ID            string     `json:"id"`
	At            httpx.Time `json:"at"`
	SiteID        *string    `json:"siteId"`
	ActorUserID   *string    `json:"actorUserId"`
	ActorName     *string    `json:"actorName"`
	Action        string     `json:"action"`
	TargetType    *string    `json:"targetType"`
	TargetID      *string    `json:"targetId"`
	Result        string     `json:"result"`
	CorrelationID string     `json:"correlationId"`
	Details       any        `json:"details"`
}

type Page struct {
	Events     []Event `json:"events"`
	NextCursor *string `json:"nextCursor"`
}

// Reader GET /audit-events.
type Reader struct{ DB *sql.DB }

// List so‘rovni tekshiradi (400), ruxsatni tekshiradi (403, audit’ga yoziladi) va faqat shundan keyin cursor’ni ochadi (Nest tartibi).
func (r *Reader) List(ctx context.Context, a *access.Actor, corr string, params url.Values) (*Page, error) {
	q, ok := parseQuery(params)
	if !ok {
		return nil, httpx.Validation
	}
	on := audit.Target{TargetType: "site", TargetID: "*"}
	if q.siteID != nil {
		on.TargetID = *q.siteID
	}
	if err := access.Require(ctx, r.DB, a, corr, "audit.read", access.Target{OrganizationID: a.OrganizationID, SiteID: q.siteID}, on); err != nil {
		return nil, err
	}
	var cur cursor
	if q.before != "" {
		if cur, ok = decodeCursor(q.before); !ok {
			return nil, httpx.Validation
		}
	}
	args := []any{a.OrganizationID}
	arg := func(v any, cast string) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args)) + cast
	}
	where := []string{"e.organization_id = $1"}
	if q.siteID != nil {
		where = append(where, "e.site_id = "+arg(*q.siteID, "::uuid"))
	}
	if q.actorUserID != nil {
		where = append(where, "e.actor_user_id = "+arg(*q.actorUserID, "::uuid"))
	}
	if q.action != "" {
		var clauses []string
		for name := range strings.SplitSeq(q.action, ",") {
			// starts_with: LIKE’dagi `_` (remote_session) namuna belgisi bo‘lib qolmasin.
			if prefix, group := strings.CutSuffix(name, "*"); group {
				clauses = append(clauses, "starts_with(e.action, "+arg(prefix, "")+")")
			} else {
				clauses = append(clauses, "e.action = "+arg(name, ""))
			}
		}
		where = append(where, "("+strings.Join(clauses, " OR ")+")")
	}
	if q.before != "" {
		where = append(where, "(e.at, e.id) < ("+arg(cur.at, "::timestamptz")+", "+arg(cur.id, "::uuid")+")")
	}
	limitArg := arg(q.limit+1, "") // so‘rov matnidan oldin: arg tartibi parametr raqamlarini belgilaydi
	rows, err := r.DB.QueryContext(ctx, `SELECT e.id, e.at, e.at::text, e.site_id, e.actor_user_id, u.display_name, e.action, e.target_type,
		e.target_id, e.result, e.correlation_id, e.details::text
		FROM audit_events e LEFT JOIN users u ON u.id = e.actor_user_id
		WHERE `+strings.Join(where, " AND ")+` ORDER BY e.at DESC, e.id DESC LIMIT `+limitArg, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	page := &Page{Events: []Event{}}
	var atText []string
	for rows.Next() {
		var e Event
		var at time.Time
		var text, details string
		if err := rows.Scan(&e.ID, &at, &text, &e.SiteID, &e.ActorUserID, &e.ActorName, &e.Action, &e.TargetType,
			&e.TargetID, &e.Result, &e.CorrelationID, &details); err != nil {
			return nil, err
		}
		e.At = httpx.Time(at)
		if e.Details, err = jsonord.Parse([]byte(details)); err != nil {
			return nil, err
		}
		page.Events = append(page.Events, e)
		atText = append(atText, text)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(page.Events) > q.limit {
		page.Events = page.Events[:q.limit]
		last := q.limit - 1
		next, err := encodeCursor(atText[last], page.Events[last].ID)
		if err != nil {
			return nil, err
		}
		page.NextCursor = &next
	}
	return page, nil
}
