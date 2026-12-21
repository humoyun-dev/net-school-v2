package migrate_test

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/migrate"
)

type row struct {
	ID      int
	Hash    string
	Created int64
}

func journalRows(t *testing.T, db *sql.DB) []row {
	t.Helper()
	rows, err := db.Query(`select id, hash, created_at from drizzle.__drizzle_migrations order by id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.ID, &r.Hash, &r.Created); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

// fixture migratsiyalar katalogini yozadi: tags[i] fayli sqls[i] matni, jurnal `when` qiymatlari 1000*(i+1).
func fixture(t *testing.T, sqls ...string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "meta"), 0o755); err != nil {
		t.Fatal(err)
	}
	type entry struct {
		Tag  string `json:"tag"`
		When int64  `json:"when"`
	}
	var entries []entry
	for i, body := range sqls {
		tag := fmt.Sprintf("%04d_m", i)
		if err := os.WriteFile(filepath.Join(dir, tag+".sql"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		entries = append(entries, entry{tag, int64(1000 * (i + 1))})
	}
	raw, _ := json.Marshal(map[string]any{"entries": entries})
	if err := os.WriteFile(filepath.Join(dir, "meta", "_journal.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func tableExists(t *testing.T, db *sql.DB, name string) bool {
	t.Helper()
	var ok bool
	if err := db.QueryRow(`select to_regclass('public.' || $1) is not null`, name).Scan(&ok); err != nil {
		t.Fatal(err)
	}
	return ok
}

// Haqiqiy apps/api/drizzle: jurnal qatorlari drizzle yozadigan qiymatlar (sha256(matn), jurnal `when`) bilan, ikkinchi Up esa hech narsa o‘zgartirmaydi.
func TestUpRecordsDrizzleJournal(t *testing.T) {
	db := testdb.Empty(t)
	dir := testdb.DrizzleDir(t)
	if err := migrate.Up(t.Context(), db, dir); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "meta", "_journal.json"))
	if err != nil {
		t.Fatal(err)
	}
	var journal struct {
		Entries []struct {
			Tag  string `json:"tag"`
			When int64  `json:"when"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(raw, &journal); err != nil {
		t.Fatal(err)
	}
	var want []row
	for i, e := range journal.Entries {
		body, err := os.ReadFile(filepath.Join(dir, e.Tag+".sql"))
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(body)
		want = append(want, row{i + 1, hex.EncodeToString(sum[:]), e.When})
	}
	got := journalRows(t, db)
	if len(want) < 40 || !reflect.DeepEqual(got, want) {
		t.Fatalf("jurnal mos emas: %d qator, kutilgan %d", len(got), len(want))
	}
	if !tableExists(t, db, "devices") {
		t.Fatal("sxema qo‘llanmadi")
	}
	if err := migrate.Up(t.Context(), db, dir); err != nil {
		t.Fatal(err)
	}
	if again := journalRows(t, db); !reflect.DeepEqual(again, got) {
		t.Fatal("ikkinchi Up jurnalni o‘zgartirdi")
	}
}

// Faqat jurnaldagi oxirgi created_at dan yangi migratsiyalar qo‘llanadi; fayl `--> statement-breakpoint` bo‘yicha bo‘linadi.
func TestUpAppliesOnlyNewerAndSplitsStatements(t *testing.T) {
	db := testdb.Empty(t)
	dir := fixture(t,
		"CREATE TABLE a (v text);--> statement-breakpoint\nINSERT INTO a VALUES ('x; y');",
		"CREATE TABLE b (id int);")
	if err := migrate.Up(t.Context(), db, dir); err != nil {
		t.Fatal(err)
	}
	var v string
	if err := db.QueryRow(`select v from a`).Scan(&v); err != nil || v != "x; y" {
		t.Fatalf("v=%q err=%v", v, err)
	}
	if got := journalRows(t, db); len(got) != 2 || got[0].Created != 1000 || got[1].Created != 2000 {
		t.Fatalf("jurnal: %+v", got)
	}
	// Yangi migratsiya qo‘shiladi, eskilari qayta ishlamaydi (CREATE TABLE a qayta bajarilsa xato berar edi).
	dir2 := fixture(t,
		"CREATE TABLE a (v text);--> statement-breakpoint\nINSERT INTO a VALUES ('x; y');",
		"CREATE TABLE b (id int);",
		"CREATE TABLE c (id int);")
	if err := migrate.Up(t.Context(), db, dir2); err != nil {
		t.Fatal(err)
	}
	if !tableExists(t, db, "c") || len(journalRows(t, db)) != 3 {
		t.Fatal("uchinchi migratsiya qo‘llanmadi")
	}
}

// Oxirgi created_at dan eski yoki teng `when` hech qachon qo‘llanmaydi (drizzle qoidasi), Nest yozgan jurnal ham shunday o‘qiladi.
func TestUpTrustsNewestJournalRow(t *testing.T) {
	db := testdb.Empty(t)
	if _, err := db.Exec(`CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);
		INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('x', 2000)`); err != nil {
		t.Fatal(err)
	}
	if err := migrate.Up(t.Context(), db, fixture(t, "CREATE TABLE a (id int);", "CREATE TABLE b (id int);", "CREATE TABLE c (id int);")); err != nil {
		t.Fatal(err)
	}
	if tableExists(t, db, "a") || tableExists(t, db, "b") || !tableExists(t, db, "c") {
		t.Fatal("faqat 2000 dan yangi migratsiya qo‘llanishi kerak edi")
	}
}

// Biror migratsiya xato bersa oldingilari ham qaytariladi va jurnalga hech narsa yozilmaydi.
func TestUpIsAtomic(t *testing.T) {
	db := testdb.Empty(t)
	dir := fixture(t, "CREATE TABLE a (id int);", "CREATE TABLE b (id int);--> statement-breakpoint\nSELECT * FROM yoq_jadval;")
	if err := migrate.Up(t.Context(), db, dir); err == nil {
		t.Fatal("xato kutilgan edi")
	}
	var journal bool
	if err := db.QueryRow(`select to_regclass('drizzle.__drizzle_migrations') is not null`).Scan(&journal); err != nil {
		t.Fatal(err)
	}
	if tableExists(t, db, "a") || tableExists(t, db, "b") || journal {
		t.Fatal("qisman qo‘llangan")
	}
}

// Fayl oxiridagi "--> statement-breakpoint" bo‘sh oxirgi bo‘lak beradi (drizzle uni ham bajaradi): xato bo‘lmasligi kerak.
func TestUpToleratesTrailingBreakpoint(t *testing.T) {
	db := testdb.Empty(t)
	if err := migrate.Up(t.Context(), db, fixture(t, "CREATE TABLE a (id int);--> statement-breakpoint\n")); err != nil {
		t.Fatal(err)
	}
	if !tableExists(t, db, "a") || len(journalRows(t, db)) != 1 {
		t.Fatal("migratsiya qo‘llanmadi")
	}
}

// Bir vaqtda ikki Go nusxasi (HUB_MIGRATE=1): ikkalasi nil qaytaradi, har migratsiya jurnalda bir martadan.
func TestUpConcurrentCallsSerialise(t *testing.T) {
	db := testdb.Empty(t)
	dir := testdb.DrizzleDir(t)
	errs := make(chan error, 2)
	for range 2 {
		go func() { errs <- migrate.Up(t.Context(), db, dir) }()
	}
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	var rows, distinct int
	if err := db.QueryRow(`select count(*), count(distinct created_at) from drizzle.__drizzle_migrations`).Scan(&rows, &distinct); err != nil {
		t.Fatal(err)
	}
	if rows < 40 || rows != distinct {
		t.Fatalf("jurnal: %d qator, %d noyob", rows, distinct)
	}
}

func TestUpRejectsMissingJournalAndFile(t *testing.T) {
	db := testdb.Empty(t)
	if err := migrate.Up(t.Context(), db, t.TempDir()); err == nil {
		t.Fatal("jurnalsiz katalog xato berishi kerak")
	}
	dir := fixture(t, "SELECT 1;")
	if err := os.Remove(filepath.Join(dir, "0000_m.sql")); err != nil {
		t.Fatal(err)
	}
	if err := migrate.Up(t.Context(), db, dir); err == nil {
		t.Fatal("fayl yo‘q — xato kutilgan edi")
	}
}
