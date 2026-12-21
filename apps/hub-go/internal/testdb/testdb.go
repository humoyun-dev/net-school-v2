// Package testdb PostgreSQL’ga tayanadigan Go sinovlari uchun vaqtinchalik baza yaratadi.
package testdb

import (
	"crypto/rand"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/lib/pq"
)

// New TEST_DATABASE_URL serverida yangi baza ochadi, apps/api/drizzle migratsiyalarini qo‘llaydi va sinov oxirida bazani o‘chiradi.
// TEST_DATABASE_URL bo‘lmasa sinov o‘tkazib yuboriladi.
func New(t *testing.T) *sql.DB {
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
	files, err := filepath.Glob(filepath.Join(drizzleDir(t), "[0-9]*.sql"))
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

// drizzleDir sinov katalogidan yuqoriga chiqib apps/api/drizzle ni topadi.
func drizzleDir(t *testing.T) string {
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
