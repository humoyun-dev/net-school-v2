// Package migrate apps/api/drizzle SQL fayllarini drizzle-orm migratori kabi qo‘llaydi.
// Jurnal jadvali, hash, created_at va qo‘llash qoidasi drizzle-orm 0.45.4 (migrator.js, pg-core/dialect.js) bilan bir xil,
// shuning uchun NestJS ham, Go ham bir bazani migratsiya qila oladi va ikkinchisi hech narsa qilmaydi.
package migrate

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type migration struct {
	statements []string
	millis     int64
	hash       string
}

// read drizzle-orm readMigrationFiles bilan bir xil: jurnal tartibi, har fayl uchun sha256(matn),
// "--> statement-breakpoint" bo‘yicha bo‘laklar.
func read(dir string) ([]migration, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "meta", "_journal.json"))
	if err != nil {
		return nil, errors.New("meta/_journal.json topilmadi")
	}
	var journal struct {
		Entries []struct {
			Tag  string `json:"tag"`
			When int64  `json:"when"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(raw, &journal); err != nil {
		return nil, fmt.Errorf("meta/_journal.json: %w", err)
	}
	out := make([]migration, 0, len(journal.Entries))
	for _, e := range journal.Entries {
		body, err := os.ReadFile(filepath.Join(dir, e.Tag+".sql"))
		if err != nil {
			return nil, fmt.Errorf("%s.sql topilmadi", e.Tag)
		}
		sum := sha256.Sum256(body)
		out = append(out, migration{
			statements: strings.Split(string(body), "--> statement-breakpoint"),
			millis:     e.When,
			hash:       hex.EncodeToString(sum[:]),
		})
	}
	return out, nil
}

// Up hali qo‘llanmagan migratsiyalarni bitta tranzaksiyada qo‘llaydi (pg-core/dialect.js migrate()):
// jurnal jadvali tranzaksiyadan oldin yaratiladi, oxirgi created_at bir marta o‘qiladi va faqat undan yangi `when` qo‘llanadi.
// Ikki jarayon bir vaqtda ishga tushsa (drizzle kabi qulf yo‘q) ikkinchisi duplikat obyekt xatosi bilan qaytariladi va hech narsa yozmaydi.
func Up(ctx context.Context, db *sql.DB, dir string) error {
	migrations, err := read(dir)
	if err != nil {
		return err
	}
	if _, err := db.ExecContext(ctx, `CREATE SCHEMA IF NOT EXISTS "drizzle"`); err != nil {
		return err
	}
	if _, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
				id SERIAL PRIMARY KEY,
				hash text NOT NULL,
				created_at bigint
			)`); err != nil {
		return err
	}
	// `Number(null) < x` JavaScript’da true: NULL created_at bo‘sh jurnal kabi.
	var last sql.NullInt64
	var found bool
	err = db.QueryRowContext(ctx, `select created_at from "drizzle"."__drizzle_migrations" order by created_at desc limit 1`).Scan(&last)
	switch {
	case err == nil:
		found = true
	case !errors.Is(err, sql.ErrNoRows):
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, m := range migrations {
		if found && last.Int64 >= m.millis {
			continue
		}
		for _, stmt := range m.statements {
			if _, err := tx.ExecContext(ctx, stmt); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `insert into "drizzle"."__drizzle_migrations" ("hash", "created_at") values($1, $2)`, m.hash, m.millis); err != nil {
			return err
		}
	}
	return tx.Commit()
}
