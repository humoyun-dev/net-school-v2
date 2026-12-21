// Package testdb PostgreSQL’ga tayanadigan Go sinovlari uchun vaqtinchalik baza yaratadi.
package testdb

import (
	"crypto/rand"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/migrate"
	"github.com/lib/pq"
)

// New bo‘sh baza ochib, unga apps/api/drizzle migratsiyalarini migrate.Up bilan (NestJS migratori kabi) qo‘llaydi.
func New(t *testing.T) *sql.DB {
	t.Helper()
	db := Empty(t)
	if err := migrate.Up(t.Context(), db, DrizzleDir(t)); err != nil {
		t.Fatal(err)
	}
	return db
}

// Empty TEST_DATABASE_URL serverida bo‘sh baza ochadi va sinov oxirida o‘chiradi.
// TEST_DATABASE_URL bo‘lmasa sinov o‘tkazib yuboriladi.
func Empty(t *testing.T) *sql.DB {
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
	name := "ns_test_" + rand.Text()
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
	return db
}

// URL db sinov bazasining manzili (LISTEN kabi alohida ulanish uchun): TEST_DATABASE_URL, baza nomi almashtirilgan.
func URL(t *testing.T, db *sql.DB) string {
	t.Helper()
	var name string
	if err := db.QueryRowContext(t.Context(), `SELECT current_database()`).Scan(&name); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(os.Getenv("TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	return u.String()
}

// DrizzleDir sinov katalogidan yuqoriga chiqib apps/api/drizzle ni topadi.
func DrizzleDir(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		candidate := filepath.Join(dir, "api", "drizzle")
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
		if parent := filepath.Dir(dir); parent != dir {
			dir = parent
			continue
		}
		t.Fatal("apps/api/drizzle topilmadi")
	}
}

// OrgUser yangi tashkilot va unda bitta foydalanuvchi yaratadi (idempotency va audit sinovlari uchun).
func OrgUser(t *testing.T, db *sql.DB) (orgID, userID string) {
	t.Helper()
	err := db.QueryRow(`
		WITH o AS (INSERT INTO organizations (name) VALUES ('sinov') RETURNING id),
		u AS (INSERT INTO users (organization_id, username, display_name, password_hash)
			SELECT id, 'u' || substr(gen_random_uuid()::text, 1, 8), 'Sinov', 'fixture' FROM o RETURNING id, organization_id)
		SELECT organization_id, id FROM u`).Scan(&orgID, &userID)
	if err != nil {
		t.Fatal(err)
	}
	return orgID, userID
}
