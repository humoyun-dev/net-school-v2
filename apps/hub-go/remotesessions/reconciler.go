package remotesessions

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"log"
	"regexp"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/lib/pq"
)

// PrincipalStore MeshCentral’dagi `ns-sess-*` principal’lar (meshcentral.Principals).
type PrincipalStore interface {
	ListSessionPrincipals(ctx context.Context) ([]meshcentral.ListedPrincipal, error)
	Revoke(ctx context.Context, userID string) error
}

const (
	reconcileInterval = 5 * time.Minute
	// Birinchi muvaffaqiyatli ro‘yxatlashgacha principal o‘tishi tezroq qaytariladi: 5 s, 10 s, … 60 s gacha.
	retryMin = 5 * time.Second
	retryMax = 60 * time.Second
)

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Reconciler reconciler.ts: DB va MeshCentral mosligi. Shlyuz registry’si xotirada: hub qayta ishga tushsa hech bir sessiya
// tirik emas, shuning uchun startda yopilmagan hamma sessiya `restart` bilan yopiladi. Principal o‘tishi doim bir xil qoida bilan:
// faqat yopilgan yoki DB’da yo‘q sessiyaning principal’i o‘chiriladi. Ro‘yxatni adapter faqat `ns-sess-*` user’lardan tuzadi.
// shortcut: bitta shlyuz nusxasi uchun (Nest kabi); bir nechta Go nusxasida keyingi nusxaning starti boshqasining tirik
// sessiyalarini yopadi. cmd/hub uni faqat HUB_WORKERS_OWNER=go va MeshCentral sozlanganda ishga tushiradi.
type Reconciler struct {
	DB         *sql.DB
	Now        func() time.Time
	Principals PrincipalStore // nil — MeshCentral sozlanmagan
	listed     bool
	retries    int
}

func newUUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func (r *Reconciler) now() time.Time {
	if r.Now != nil {
		return r.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Run startda DB’dagi sessiyalarni yopib, so‘ng davriy o‘tadi; ctx tugaguncha qaytmaydi. Birinchi o‘tish tinglashdan oldin
// tugashi uchun chaqiruvchi Startup’ni alohida chaqiradi.
func (r *Reconciler) Run(ctx context.Context) {
	for {
		delay := reconcileInterval
		if !r.listed && r.Principals != nil {
			delay = min(retryMax, retryMin<<min(r.retries, 30))
			r.retries++
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		r.safe(ctx, false)
	}
}

// Startup birinchi o‘tish (DB qismi MeshCentral holatiga bog‘liq emas).
func (r *Reconciler) Startup(ctx context.Context) { r.safe(ctx, true) }

func (r *Reconciler) safe(ctx context.Context, startup bool) {
	if _, _, err := r.Reconcile(ctx, startup); err != nil {
		log.Printf("Remote reconciliation failed: %v", err)
	}
}

// Reconcile startup faqat DB’dagi hamma yopilmagan sessiyani yopish qadamini boshqaradi.
func (r *Reconciler) Reconcile(ctx context.Context, startup bool) (closed, deleted int, err error) {
	if startup {
		tx, err := r.DB.BeginTx(ctx, nil)
		if err != nil {
			return 0, 0, err
		}
		defer tx.Rollback()
		if closed, err = CloseAll(ctx, tx, "restart", r.now(), "reconcile-"+newUUID()); err != nil {
			return 0, 0, err
		}
		if err := tx.Commit(); err != nil {
			return 0, 0, err
		}
	}
	deleted, err = r.deletePrincipals(ctx)
	return closed, deleted, err
}

func (r *Reconciler) deletePrincipals(ctx context.Context) (int, error) {
	if r.Principals == nil {
		return 0, nil
	}
	principals, err := r.Principals.ListSessionPrincipals(ctx)
	if err != nil {
		log.Printf("Listing session principals failed: %s", describe(err))
		return 0, nil
	}
	r.listed = true
	// Ro‘yxat DB so‘rovidan oldin olinadi: ro‘yxatdagi principal’ning sessiya qatori undan oldin commit qilingan, shuning uchun
	// "DB’da yo‘q" haqiqatan noma’lum sessiya. UUID bo‘lmagan id DB’da bo‘lishi mumkin emas.
	var ids []string
	for _, p := range principals {
		if uuidPattern.MatchString(p.SessionID) {
			ids = append(ids, strings.ToLower(p.SessionID))
		}
	}
	live := map[string]bool{}
	if len(ids) > 0 {
		rows, err := r.DB.QueryContext(ctx, `SELECT id FROM remote_sessions WHERE id = ANY($1::uuid[]) AND status <> 'closed'`, pq.Array(ids))
		if err != nil {
			return 0, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return 0, err
			}
			live[id] = true
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return 0, err
		}
	}
	deleted := 0
	for _, p := range principals {
		if live[strings.ToLower(p.SessionID)] {
			continue
		}
		if err := r.Principals.Revoke(ctx, p.UserID); err != nil {
			log.Printf("Revoking a session principal failed: %s", describe(err))
			continue
		}
		deleted++
	}
	return deleted, nil
}

// describe faqat kod yoki xabar: adapter xatosining Detail’i upstream javobini olib yurishi mumkin.
func describe(err error) string {
	if code := meshcentral.CodeOf(err); code != "" {
		return code
	}
	return err.Error()
}
