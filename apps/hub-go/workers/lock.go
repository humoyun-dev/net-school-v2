// Package workers fon ishchilari (apps/api/src/modules/workers). Har ishchini bir vaqtda faqat bitta jarayon bajaradi:
// bir nechta Go nusxasi bitta bazada ishlasa, ishchi nomidagi PostgreSQL advisory lock’ini ushlagani tick qiladi.
package workers

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"log"
	"time"
)

// lockQuery sessiya darajasidagi qulf. hashtext int4 qaytaradi, shuning uchun bigint kalitning yuqori 32 biti 0 yoki
// 0xFFFFFFFF: migratorning 0x4e534d4947520001 kaliti bilan to‘qnashmaydi; ishchi nomlari Nest yozuvlar kaliti (7310002) bilan ham
// to‘qnashmasligi sinovda tekshiriladi. Ikki int’li kalitlar (xona, shlyuz) alohida maydon.
const lockQuery = `SELECT pg_try_advisory_lock(hashtext('netschool.worker.' || $1))`

// Run name ishchisining tick’ini every oralig‘ida, faqat qulfni ushlagan jarayonda bajaradi; ctx tugaguncha qaytmaydi.
// Qulf alohida ulanishda turadi va har tick oldidan tekshiriladi. Ulanish uzilsa PostgreSQL qulfni bo‘shatadi, boshqa
// nusxa uni every ichida oladi (uzilgan nusxaning joriy tick’i tugaguncha qisqa ustma-ustlik bo‘lishi mumkin: ishchilar
// qatorlarni `FOR UPDATE SKIP LOCKED` bilan oladi).
func Run(ctx context.Context, db *sql.DB, name string, every time.Duration, tick func(context.Context) error) {
	run(ctx, db, name, every, nil, tick)
}

// run kick: ishlayotgan tick tugagach darhol yana bitta tick (Nest `kick()`: ustma-ust bo‘lmaydi, yo‘qolmaydi).
func run(ctx context.Context, db *sql.DB, name string, every time.Duration, kick <-chan struct{}, tick func(context.Context) error) {
	for {
		if conn := acquire(ctx, db, name); conn != nil {
			own(ctx, conn, name, every, kick, tick)
			drop(conn)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}

func acquire(ctx context.Context, db *sql.DB, name string) *sql.Conn {
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil
	}
	var held bool
	switch err := conn.QueryRowContext(ctx, lockQuery, name).Scan(&held); {
	case err != nil:
		drop(conn) // natija noma’lum: qulf pool’dagi sessiyada qolib ketmasin
	case !held:
		conn.Close() // qulf olinmadi, ulanish pool’ga qaytadi (zaxira nusxa har every’da yangi TLS ochmasin)
	default:
		return conn
	}
	return nil
}

func own(ctx context.Context, conn *sql.Conn, name string, every time.Duration, kick <-chan struct{}, tick func(context.Context) error) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		probe, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := conn.ExecContext(probe, `SELECT 1`)
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				log.Printf("%s ishchisi qulf ulanishini yo‘qotdi: %v", name, err)
			}
			return
		}
		if err := tick(ctx); err != nil && ctx.Err() == nil {
			log.Printf("%s ishchisi tick xatosi: %v", name, err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-kick:
		}
	}
}

// drop jismoniy ulanishni yopadi: sessiya qulfi bilan pool’ga qaytmaydi, PostgreSQL qulfni o‘zi bo‘shatadi.
func drop(conn *sql.Conn) {
	_ = conn.Raw(func(any) error { return driver.ErrBadConn })
	_ = conn.Close()
}
