package campus

// campus-executor.service.ts: markazdan kelgan amalni tekshiradi va mavjud xizmat orqali xizmat foydalanuvchisi
// nomidan bajaradi. Bir amal bir marta (campus_action_receipts PK); natija markaz 200 qaytarguncha yuboriladi.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/canonjson"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
)

const (
	// expiryTolerance kampus va markaz soatlari farqi uchun.
	expiryTolerance = 30 * time.Second
	// maxResults campusSyncSchema.actionResults chegarasi.
	maxResults = 100
	// downloadGiveUp shuncha vaqtda paket yuklanmasa amal failed/download_failed.
	downloadGiveUp = 24 * time.Hour
)

// Kampusning o‘z tekshiruvi rad etgan kodlar. Siyosatda eskirgan versiya va yo‘q oboi rasmi ham rad etish; dasturda
// paket turi va noshirlar ro‘yxati ham (kod — reason).
var (
	rejectedCodes         = map[string]bool{"scope_denied": true, "confirmation_required": true}
	baselineRejectedCodes = map[string]bool{"scope_denied": true, "confirmation_required": true, "conflict": true, "validation_failed": true}
	softwareRejectedCodes = map[string]bool{"scope_denied": true, "confirmation_required": true, "package_kind": true,
		"publishers_not_configured": true, "no_eligible_devices": true}
)

// outcome receipt’ga yoziladigan natija.
type outcome struct {
	status   string
	code     *string
	summary  *jsonord.Obj
	localRef *string
}

func object(pairs ...any) *jsonord.Obj {
	o := jsonord.NewObj()
	for i := 0; i < len(pairs); i += 2 {
		o.Set(pairs[i].(string), pairs[i+1])
	}
	return o
}

func rejected(code string) outcome {
	return outcome{status: "rejected", code: &code, summary: object()}
}

// refusal xizmatning domen xatosi (Nest ApiError); boshqasi (DB, tarmoq) — qayta uriniladi.
func refusal(err error) (code, reason string, ok bool) {
	var api *httpx.APIError
	switch {
	case errors.As(err, &api):
		return api.Code, api.Reason, true
	case errors.Is(err, access.ErrDenied):
		return "scope_denied", "", true
	case errors.Is(err, idempotency.ErrConflict):
		return "conflict", "", true
	}
	return "", "", false
}

func failure(code string, codes map[string]bool) outcome {
	out := rejected(code)
	if !codes[code] {
		out.status = "failed"
	}
	return out
}

// serviceActor xizmat foydalanuvchisi (o‘chirilgan — sessiya ocholmaydi), markaz so‘rovchisi bilan.
func (s *School) serviceActor(ctx context.Context, requestedBy requester) (*access.Actor, error) {
	a := &access.Actor{Central: &access.CentralActor{ID: requestedBy.ID, Name: requestedBy.Name}}
	err := s.db.QueryRowContext(ctx, `SELECT u.id, u.organization_id FROM central_link l JOIN users u ON u.id = l.service_user_id`).
		Scan(&a.UserID, &a.OrganizationID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errors.New("campus service user is missing")
	}
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT role, site_id FROM role_assignments WHERE user_id = $1`, a.UserID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		assignment := access.Assignment{OrganizationID: a.OrganizationID}
		var site sql.NullString
		if err := rows.Scan(&assignment.Role, &site); err != nil {
			return nil, err
		}
		if site.Valid {
			assignment.SiteID = &site.String
		}
		a.Assignments = append(a.Assignments, assignment)
	}
	return a, rows.Err()
}

func auditRejected(ctx context.Context, tx *sql.Tx, a *access.Actor, actionID, kind string, code *string) error {
	return audit.Write(ctx, tx, audit.Entry{OrganizationID: &a.OrganizationID, ActorUserID: &a.UserID,
		Action: "campus.central_action_rejected", TargetType: "campus_action", TargetID: actionID, Result: "denied",
		Details: a.Stamp(map[string]any{"kind": kind, "code": code})}, actionID)
}

// run takror yetkazish (markaz natijani olmagan) bajarilmaydi — saqlangan natija qayta yuboriladi.
func (s *School) run(ctx context.Context, action delivered) error {
	res, err := s.db.ExecContext(ctx, `UPDATE campus_action_receipts SET reported_at = NULL WHERE id = $1`, action.ID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n > 0 {
		return err
	}
	actor, err := s.serviceActor(ctx, action.RequestedBy)
	if err != nil {
		return err
	}
	now := s.now()
	out, err := s.execute(ctx, actor, action, now)
	if err != nil {
		return err
	}
	// Qabul qilingan software amali receipt’da saqlanadi: yuklash qayta ishga tushganda shundan boshlanadi.
	deploy := action.Kind == "software" && out.status == "running"
	var stored any
	if deploy {
		raw, err := jsonord.Marshal(action)
		if err != nil {
			return err
		}
		stored = string(raw)
	}
	summary, err := jsonord.Marshal(out.summary)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO campus_action_receipts (id, organization_id, received_at, status, code, summary,
		needs_refresh, local_ref, action) VALUES ($1, $2, $3, $4, $5, $6::jsonb, false, $7, $8::jsonb)`,
		action.ID, actor.OrganizationID, now, out.status, out.code, string(summary), out.localRef, stored); err != nil {
		return err
	}
	// Rad etilgan amal ham kampus auditida “markaz nomidan” ko‘rinadi (receipt bilan bitta tranzaksiyada).
	if out.status == "rejected" {
		if err := auditRejected(ctx, tx, actor, action.ID, action.Kind, out.code); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if deploy {
		s.deploy(action)
	}
	return nil
}

// execute tartib: tur va payload, muddat, keyin xizmatning o‘zi (ko‘lam, tasdiq, versiya). Quvvat kaliti = markaz amal
// ID’si: receipt yozilmay qolsa ham ikkinchi quvvat amali bo‘lmaydi; siyosatda takror `expectedVersion` bo‘yicha conflict.
func (s *School) execute(ctx context.Context, actor *access.Actor, action delivered, now time.Time) (outcome, error) {
	var request power.Request
	var base baselineInput
	var ok bool
	switch action.Kind {
	case "power":
		request, ok = powerPayload(action.Payload)
	case "baseline":
		base, ok = baselinePayload(action.Payload)
	case "software":
		_, _, ok = softwarePayload(action.Payload)
	}
	if !ok {
		return rejected("unsupported_action"), nil
	}
	if expires, ok := httpx.ParseDateTime(action.ExpiresAt); !ok || expires.Before(now.Add(-expiryTolerance)) {
		return rejected("expired"), nil
	}
	switch action.Kind {
	case "software":
		// Muddat yuklashdan oldin tekshirildi; boshlangan yuklash muddat o‘tsa ham tugaydi (deploy).
		return outcome{status: "running", summary: object("stage", "downloading")}, nil
	case "baseline":
		expected := 0
		if base.expected != nil {
			expected = *base.expected
		}
		_, version, err := s.policy.PutBaseline(ctx, actor, action.ID, &base.siteID, expected, base.document, base.confirm)
		if code, _, refused := refusal(err); refused {
			return failure(code, baselineRejectedCodes), nil
		}
		if err != nil {
			return outcome{}, err
		}
		return outcome{status: "done", summary: object("version", version.Version), localRef: &version.ID}, nil
	}
	_, body, err := s.power.Create(ctx, actor, action.ID, action.ID, request)
	if code, _, refused := refusal(err); refused {
		return failure(code, rejectedCodes), nil
	}
	if err != nil {
		return outcome{}, err
	}
	var created struct {
		ID      string        `json:"id"`
		Summary power.Summary `json:"summary"`
	}
	if err := json.Unmarshal(body, &created); err != nil {
		return outcome{}, err
	}
	return outcome{status: "running", summary: powerSummary(created.Summary), localRef: &created.ID}, nil
}

func powerSummary(s power.Summary) *jsonord.Obj {
	return object("total", s.Pending+s.Sent+s.Succeeded+s.Failed+s.Unknown+s.Cancelled, "succeeded", s.Succeeded,
		"failed", s.Failed, "unknown", s.Unknown)
}

// rolloutOutcome completed — done (ba’zi kompyuterlar xato bo‘lsa ham, sonlar summary’da), cancelled — failed, qolgani
// (running, paused) — running.
func rolloutOutcome(id, status string, s software.Summary) outcome {
	out := outcome{status: "running", localRef: &id, summary: object("stage", "deploying",
		"total", s.Queued+s.Pending+s.Done+s.Failed+s.Expired+s.Cancelled, "done", s.Done,
		"failed", s.Failed+s.Expired+s.Cancelled, "pending", s.Queued+s.Pending)}
	switch status {
	case "completed":
		out.status = "done"
	case "cancelled":
		code := "cancelled"
		out.status, out.code = "failed", &code
	}
	return out
}

// deploy paket keltiriladi, keyin bitta rollout (kalit = markaz amal ID’si). Tarmoq yoki DB xatosida receipt
// o‘zgarmaydi — keyingi tick’da refresh qayta boshlaydi (kampus qayta ishga tushganda ham).
func (s *School) deploy(action delivered) {
	if _, running := s.jobs.LoadOrStore(action.ID, true); running {
		return
	}
	s.wait.Add(1)
	go func() {
		defer s.wait.Done()
		defer s.jobs.Delete(action.ID)
		if err := s.deployNow(s.ctx, action); err != nil {
			log.Printf("campus software action %s will be retried: %v", action.ID, err)
		}
	}()
}

func (s *School) deployNow(ctx context.Context, action delivered) error {
	in, pkg, ok := softwarePayload(action.Payload)
	if !ok {
		return errors.New("stored software action is invalid")
	}
	actor, err := s.serviceActor(ctx, action.RequestedBy)
	if err != nil {
		return err
	}
	got, err := s.fetch(ctx, actor, action.ID, pkg)
	if err != nil {
		return err
	}
	out := rejected(got.code)
	out.status = got.status
	if got.packageID != "" {
		confirm := in.confirm
		_, body, err := s.software.Create(ctx, actor, action.ID, action.ID, software.Input{Type: in.kind, PackageID: got.packageID,
			Scope: in.scope, BatchSize: in.batchSize, Confirm: &confirm})
		code, reason, refused := refusal(err)
		switch {
		case refused:
			if reason != "" {
				code = reason
			}
			out = failure(code, softwareRejectedCodes)
		case err != nil:
			return err
		default:
			var created struct {
				ID      string           `json:"id"`
				Status  string           `json:"status"`
				Summary software.Summary `json:"summary"`
			}
			if err := json.Unmarshal(body, &created); err != nil {
				return err
			}
			out = rolloutOutcome(created.ID, created.Status, created.Summary)
		}
	}
	summary, err := jsonord.Marshal(out.summary)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `UPDATE campus_action_receipts SET status = $2, code = $3, summary = $4::jsonb, local_ref = $5,
		reported_at = NULL, needs_refresh = $5::uuid IS NOT NULL, result_version = result_version + 1 WHERE id = $1 AND status = 'running'`,
		action.ID, out.status, out.code, string(summary), out.localRef)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 1 && out.status == "rejected" {
		if err := auditRejected(ctx, tx, actor, action.ID, action.Kind, out.code); err != nil {
			return err
		}
	}
	return tx.Commit()
}

type receipt struct {
	id, status   string
	code         *string
	summary      *jsonord.Obj
	version      int
	needsRefresh bool
	localRef     *string
	receivedAt   time.Time
	action       sql.NullString
}

const receiptColumns = `id, status, code, summary::text, result_version, needs_refresh, local_ref, received_at, action::text`

func (s *School) receipts(ctx context.Context, where string) ([]receipt, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+receiptColumns+` FROM campus_action_receipts WHERE `+where)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []receipt
	for rows.Next() {
		var r receipt
		var summary string
		if err := rows.Scan(&r.id, &r.status, &r.code, &summary, &r.version, &r.needsRefresh, &r.localRef, &r.receivedAt, &r.action); err != nil {
			return nil, err
		}
		v, err := jsonord.Parse([]byte(summary))
		if err != nil {
			return nil, err
		}
		if r.summary, _ = v.(*jsonord.Obj); r.summary == nil {
			r.summary = object()
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// refresh bajarilayotgan amallar: summary o‘zgarsa natija yana yuboriladi. Quvvat yakunlangach done (biror qurilma
// bajargan yoki natijasi noma’lum) yoki failed. Rollout’i hali yo‘q software (yuklash uzilgan) — yuklash qaytadan,
// 24 soatdan keyin failed. Bitta receipt’ning xatosi sinxronlashni to‘xtatadi (Nest kabi).
func (s *School) refresh(ctx context.Context, now time.Time) error {
	rows, err := s.receipts(ctx, `status = 'running' OR (needs_refresh AND action IS NOT NULL AND local_ref IS NOT NULL)`)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if r.action.Valid {
			if r.localRef != nil {
				a, err := software.View(ctx, s.db, *r.localRef, false)
				if err != nil {
					return err
				}
				if err := s.update(ctx, r, rolloutOutcome(a.ID, a.Status, a.Summary)); err != nil {
					return err
				}
				continue
			}
			v, err := jsonord.Parse([]byte(r.action.String))
			if err != nil {
				return err
			}
			action, ok := parseDelivered(v)
			if !ok {
				return errors.New("stored software action is invalid")
			}
			// Ishlayotgan yuklash to‘xtatilmaydi: u tugab rollout yaratsa, kampus o‘rnatar, markaz esa failed ko‘rardi.
			if _, running := s.jobs.Load(r.id); !running && now.Sub(r.receivedAt) > downloadGiveUp {
				if err := s.giveUp(ctx, r.id); err != nil {
					return err
				}
			} else {
				s.deploy(action)
			}
			continue
		}
		if r.localRef == nil {
			continue
		}
		a, err := power.View(ctx, s.db, *r.localRef)
		if err != nil {
			return err
		}
		summary := a.Summary
		total := summary.Pending + summary.Sent + summary.Succeeded + summary.Failed + summary.Unknown + summary.Cancelled
		out := outcome{status: "running", summary: powerSummary(summary)}
		if a.Status != "running" && a.Status != "scheduled" {
			code := a.Status
			if a.Status == "completed" {
				code = "devices_failed"
			}
			out.status, out.code = "failed", &code
			if a.Status == "completed" && summary.Failed < total {
				out.status, out.code = "done", nil
			}
		}
		if err := s.update(ctx, r, out); err != nil {
			return err
		}
	}
	return nil
}

// giveUp shart bilan: receipt o‘qilgandan keyin tugagan yuklash natijasi ustidan yozilmaydi.
func (s *School) giveUp(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE campus_action_receipts SET status = 'failed', code = 'download_failed', summary = '{}',
		reported_at = NULL, result_version = result_version + 1 WHERE id = $1 AND status = 'running' AND local_ref IS NULL`, id)
	return err
}

func (s *School) update(ctx context.Context, r receipt, next outcome) error {
	before, err := canonjson.Canonical(r.summary)
	if err != nil {
		return err
	}
	after, err := canonjson.Canonical(next.summary)
	if err != nil {
		return err
	}
	same := next.status == r.status && before == after && (next.code == nil) == (r.code == nil) &&
		(next.code == nil || *next.code == *r.code)
	if !r.needsRefresh && same {
		return nil
	}
	summary, err := jsonord.Marshal(next.summary)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `UPDATE campus_action_receipts SET status = $3, code = $4, summary = $5::jsonb, reported_at = NULL,
		needs_refresh = false, result_version = $2 + 1 WHERE id = $1 AND result_version = $2`,
		r.id, r.version, next.status, next.code, string(summary))
	return err
}

func (s *School) unreported(ctx context.Context) ([]actionResult, error) {
	rows, err := s.receipts(ctx, `reported_at IS NULL AND (needs_refresh = false OR action IS NULL OR local_ref IS NULL)
		ORDER BY received_at, id LIMIT 100`)
	if err != nil {
		return nil, err
	}
	out := make([]actionResult, 0, min(len(rows), maxResults))
	for _, r := range rows {
		result := actionResult{ID: r.id, Status: r.status, Code: r.code, Summary: r.summary}
		if r.action.Valid {
			result.Version = &r.version
		}
		out = append(out, result)
	}
	return out, nil
}

// reported markaz 200 qaytargandan keyin, faqat yuborilgan holat: sync paytida fon ishi yozgan yangi natija keyingi
// tick’da ketadi.
func (s *School) reported(ctx context.Context, sent []actionResult, now time.Time) error {
	for _, r := range sent {
		summary, err := jsonord.Marshal(r.Summary)
		if err != nil {
			return err
		}
		if _, err := s.db.ExecContext(ctx, `UPDATE campus_action_receipts SET reported_at = $5 WHERE id = $1 AND status = $2
			AND ($3::int IS NULL OR result_version = $3) AND summary = $4::jsonb`, r.ID, r.Status, r.Version, string(summary), now); err != nil {
			return err
		}
	}
	return nil
}
