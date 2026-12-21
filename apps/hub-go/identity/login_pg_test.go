package identity

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/session"
)

const testPassword = "Sinov-parol-2026!"

// seedAccount yangi tashkilotda bitta foydalanuvchi yaratadi (parol testPassword).
func seedAccount(t *testing.T, db *sql.DB, username string) (orgID, userID string) {
	t.Helper()
	hash, err := HashPassword(testPassword)
	if err != nil {
		t.Fatal(err)
	}
	err = db.QueryRow(`
		WITH o AS (INSERT INTO organizations (name) VALUES ('sinov') RETURNING id)
		INSERT INTO users (organization_id, username, display_name, password_hash)
		SELECT id, $1, $1, $2 FROM o RETURNING organization_id, id`, username, hash).Scan(&orgID, &userID)
	if err != nil {
		t.Fatal(err)
	}
	return orgID, userID
}

func auditCount(t *testing.T, db *sql.DB, action, result string) (n int) {
	t.Helper()
	if err := db.QueryRow("SELECT count(*) FROM audit_events WHERE action = $1 AND result = $2", action, result).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestLoginLockoutAndThrottle(t *testing.T) {
	db := testdb.New(t)
	_, userID := seedAccount(t, db, "teacher1")
	// LoadSession soat vaqti bilan 2 soatlik jimlikni tekshiradi: qat’iy sana sinovni shu kundan keyin yiqitardi.
	now := time.Now().UTC().Truncate(time.Millisecond)
	auth := &Auth{DB: db, Throttle: NewThrottle(func() time.Time { return now }), Now: func() time.Time { return now }}
	ctx := t.Context()
	login := func(name, password string) error {
		_, _, err := auth.Login(ctx, name, password, "10.0.0.1", "corr-login")
		return err
	}

	// Katta-kichik harf farqsiz, sessiya Nest’dagi LoadSession bilan o‘qiladi.
	token, user, err := auth.Login(ctx, "TEACHER1", testPassword, "10.0.0.1", "corr-login")
	if err != nil || user.ID != userID || len(token) != 43 {
		t.Fatalf("login: %v %v %q", err, user, token)
	}
	if session, err := session.LoadSession(ctx, db, token); err != nil || session == nil || session.User.ID != userID {
		t.Fatalf("sessiya o‘qilmadi: %v %v", session, err)
	}

	// 10 xatodan keyin to‘g‘ri parol ham qulf tufayli rad etiladi; qulf 15 daqiqadan keyin tushadi.
	now = now.Add(time.Minute)
	var wg sync.WaitGroup
	var rejected atomic.Int32
	for range 20 {
		wg.Go(func() {
			if errors.Is(login("teacher1", "nope-nope-nope"), httpx.Unauthenticated) {
				rejected.Add(1)
			}
		})
	}
	wg.Wait()
	if rejected.Load() != 20 || auditCount(t, db, "auth.lockout", "succeeded") != 1 {
		t.Fatalf("rad etildi %d, qulf yozuvlari %d", rejected.Load(), auditCount(t, db, "auth.lockout", "succeeded"))
	}
	if !errors.Is(login("teacher1", testPassword), httpx.Unauthenticated) {
		t.Fatal("qulflangan hisob kirmasligi kerak")
	}
	now = now.Add(15*time.Minute - time.Millisecond)
	if !errors.Is(login("teacher1", testPassword), httpx.Unauthenticated) {
		t.Fatal("qulf hali tugamagan")
	}
	now = now.Add(time.Millisecond)
	if err := login("teacher1", testPassword); err != nil {
		t.Fatalf("qulf tugagach kirish: %v", err)
	}
	var failed int
	var locked sql.NullTime
	db.QueryRow("SELECT failed_login_count, locked_until FROM users WHERE id = $1", userID).Scan(&failed, &locked)
	if failed != 0 || locked.Valid {
		t.Fatalf("hisoblagich tozalanmadi: %d %v", failed, locked)
	}

	// IP bo‘yicha 30 urinish; oyna 60 soniyada yangilanadi. (Yuqoridagi urinishlar shu IP’ni to‘ldirgan.)
	now = now.Add(time.Minute)
	for i := range 30 {
		if err := login("ghost", "x-x-x-x-x-x"); !errors.Is(err, httpx.Unauthenticated) {
			t.Fatalf("%d: %v", i, err)
		}
	}
	if err := login("teacher1", testPassword); !errors.Is(err, httpx.RateLimited) {
		t.Fatalf("31-urinish: %v", err)
	}
	now = now.Add(time.Minute)
	if err := login("teacher1", testPassword); err != nil {
		t.Fatal(err)
	}
}

func TestLoginDisabledUnknownAndAudit(t *testing.T) {
	db := testdb.New(t)
	orgID, userID := seedAccount(t, db, "teacher1")
	auth := &Auth{DB: db, Throttle: NewThrottle(time.Now)}
	ctx := t.Context()
	if _, err := db.Exec("UPDATE users SET disabled_at = now() WHERE id = $1", userID); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"teacher1", "ghost", "İteacher1"} {
		if _, _, err := auth.Login(ctx, name, testPassword, "10.0.0.2", "corr-x"); !errors.Is(err, httpx.Unauthenticated) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	// O‘chirilgan hisob: sabab disabled va tashkilot bor; noma’lum nom: tashkilotsiz, nishonsiz.
	rows, err := db.Query(`SELECT organization_id, target_id, details->>'reason', actor_user_id FROM audit_events WHERE action = 'auth.login' ORDER BY details->>'reason'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got [][4]sql.NullString
	for rows.Next() {
		var r [4]sql.NullString
		rows.Scan(&r[0], &r[1], &r[2], &r[3])
		got = append(got, r)
	}
	if len(got) != 3 || got[0][2].String != "bad_credentials" || got[0][0].Valid || got[0][1].Valid ||
		got[2][2].String != "disabled" || got[2][0].String != orgID || got[2][1].String != userID || got[2][3].Valid {
		t.Fatalf("audit: %v", got)
	}
}

func TestChangePassword(t *testing.T) {
	db := testdb.New(t)
	_, userID := seedAccount(t, db, "teacher1")
	auth := &Auth{DB: db, Throttle: NewThrottle(time.Now)}
	ctx := t.Context()
	var sessions [2]string
	var tokens [2]string
	for i := range sessions {
		token, _, err := auth.Login(ctx, "teacher1", testPassword, "10.0.0.3", "corr-pw")
		if err != nil {
			t.Fatal(err)
		}
		tokens[i] = token
		s, _ := session.LoadSession(ctx, db, token)
		sessions[i] = s.ID
	}
	if err := auth.ChangePassword(ctx, userID, sessions[0], "wrong-password-123", "Yangi-uzun-parol-1", "corr-pw"); !errors.Is(err, httpx.Unauthenticated) {
		t.Fatalf("noto‘g‘ri joriy parol: %v", err)
	}
	if err := auth.ChangePassword(ctx, userID, sessions[0], testPassword, "Yangi-uzun-parol-1", "corr-pw"); err != nil {
		t.Fatal(err)
	}
	if s, _ := session.LoadSession(ctx, db, tokens[0]); s == nil {
		t.Fatal("joriy sessiya qolishi kerak")
	}
	if s, _ := session.LoadSession(ctx, db, tokens[1]); s != nil {
		t.Fatal("boshqa sessiya o‘chirilishi kerak")
	}
	if _, _, err := auth.Login(ctx, "teacher1", "Yangi-uzun-parol-1", "10.0.0.3", "corr-pw"); err != nil {
		t.Fatalf("yangi parol bilan kirish: %v", err)
	}
	if auditCount(t, db, "auth.password_changed", "failed") != 1 || auditCount(t, db, "auth.password_changed", "succeeded") != 1 {
		t.Fatal("parol almashtirish auditi")
	}
	if err := auth.Logout(ctx, userID, "00000000-0000-4000-8000-000000000000", sessions[0], "corr-out"); err == nil {
		// tashkilot ID noto‘g‘ri bo‘lsa FK audit yozuvini rad etadi, sessiya o‘chmaydi
		t.Fatal("noto‘g‘ri tashkilot bilan chiqish o‘tmasligi kerak")
	}
	if s, _ := session.LoadSession(context.Background(), db, tokens[0]); s == nil {
		t.Fatal("audit yozilmasa sessiya o‘chmasligi kerak")
	}
}
