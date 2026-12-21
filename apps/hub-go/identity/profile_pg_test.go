package identity

import (
	"context"
	"crypto/rand"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lib/pq"
)

// TEST_DATABASE_URL orqali faqat yangi sinov bazasini yaratamiz.
func profileTestDB(t *testing.T) *sql.DB {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("ajratilgan PostgreSQL uchun TEST_DATABASE_URL kerak")
	}
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		t.Fatal("PostgreSQL sinov manzili kerak")
	}
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	name := "ns_identity_" + rand.Text()
	if _, err := admin.Exec("CREATE DATABASE " + pq.QuoteIdentifier(name)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec("DROP DATABASE " + pq.QuoteIdentifier(name)); err != nil {
			t.Error(err)
		}
	})
	u.Path = "/" + name
	db, err := sql.Open("postgres", u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	files, err := filepath.Glob("../../api/drizzle/[0-9]*.sql")
	if err != nil || len(files) == 0 {
		t.Fatal("API migratsiyalari topilmadi")
	}
	for _, file := range files {
		body, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(string(body)); err != nil {
			t.Fatalf("%s: %v", filepath.Base(file), err)
		}
	}
	return db
}

func TestProfileAfterSessionLock(t *testing.T) {
	db := profileTestDB(t)
	var userID string
	err := db.QueryRow(`
		WITH org AS (INSERT INTO organizations (name) VALUES ('sinov') RETURNING id)
		INSERT INTO users (organization_id, username, display_name, password_hash, must_change_password)
		SELECT id, 'sinov', 'Sinov', 'fixture', true FROM org RETURNING id`).Scan(&userID)
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []string{"expire", "revoke", "role"} {
		t.Run(change, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			var id string
			err := db.QueryRowContext(ctx, `
				INSERT INTO auth_sessions (user_id, token_hash, last_seen_at, expires_at)
				VALUES ($1, sha256(convert_to($2, 'UTF8')), now() - interval '61 seconds', now() + interval '1 hour')
				RETURNING id`, userID, change).Scan(&id)
			if err != nil {
				t.Fatal(err)
			}
			holder, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer holder.Rollback()
			var pid int
			err = holder.QueryRowContext(ctx, "SELECT pg_backend_pid() FROM auth_sessions WHERE id=$1 FOR UPDATE", id).Scan(&pid)
			if err != nil {
				t.Fatal(err)
			}
			type result struct {
				profile *Profile
				err     error
			}
			done := make(chan result, 1)
			go func() {
				p, err := LoadProfile(ctx, db, change)
				done <- result{p, err}
			}()
			for {
				var blocked bool
				err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT FROM pg_stat_activity
					WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid)))`, pid).Scan(&blocked)
				if err != nil {
					t.Fatal(err)
				}
				if blocked {
					break
				}
				time.Sleep(time.Millisecond)
			}
			switch change {
			case "expire":
				// So‘rov qulfni kutayotganida uning mutlaq muddati o‘tadi.
				expires := time.Now().UTC().Add(5 * time.Millisecond)
				_, err = holder.ExecContext(ctx, "UPDATE auth_sessions SET expires_at=$2 WHERE id=$1", id, expires)
				time.Sleep(time.Until(expires))
			case "revoke":
				_, err = holder.ExecContext(ctx, "DELETE FROM auth_sessions WHERE id=$1", id)
			case "role":
				_, err = holder.ExecContext(ctx, `INSERT INTO role_assignments (user_id, organization_id, role)
					SELECT id, organization_id, 'school_admin' FROM users WHERE id=$1`, userID)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err = holder.Commit(); err != nil {
				t.Fatal(err)
			}
			got := <-done
			if got.err != nil {
				t.Fatal(got.err)
			}
			if change == "role" {
				p := got.profile
				if p == nil || p.User.ID != userID || !p.User.MustChangePassword || len(p.Assignments) != 1 ||
					p.Assignments[0] != (Assignment{Role: "school_admin"}) || p.RoomIDs == nil || len(p.RoomIDs) != 0 {
					t.Fatal("qulfdan keyingi ochiq profil mos emas")
				}
				return
			}
			var exists bool
			if err := db.QueryRowContext(ctx, "SELECT EXISTS(SELECT FROM auth_sessions WHERE id=$1)", id).Scan(&exists); err != nil {
				t.Fatal(err)
			}
			if got.profile != nil || exists {
				t.Fatal("bekor qilingan yoki muddati tugagan sessiya qayta ishlatildi")
			}
		})
	}
}
