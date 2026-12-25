package workers

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessonfiles"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
	"github.com/humoyun-dev/net-school/apps/hub-go/media"
	"github.com/humoyun-dev/net-school/apps/hub-go/recordings"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
	"github.com/lib/pq"
)

// Qiymatlar maintenance.worker.ts bilan bir xil.
const (
	day = 24 * time.Hour
	// MaintenanceInterval tick oralig‘i.
	MaintenanceInterval  = time.Second
	purgeEvery           = time.Minute
	archiveScan          = 60 * purgeEvery
	idempotencyRetention = day
	outboxRetention      = day
	eventsRetention      = 7 * day
)

// Result bitta tick natijasi (Nest `tick()` qaytarishi).
type Result struct{ ExpiredTargets, ExpiredAccountTargets, EndedLessons, ExpiredSessions, Purged int }

// Maintenance maintenance.worker.ts: muddat va tozalash. Eskirgan nishonlar (buyruq va hisob amali), tugagan taqiq istisnolari
// va yetkazilmagan kampus amallari (audit), rollout partiyalari, yangilanmagan ko‘rsatuvlar, vaqti tugagan darslar,
// yangilanmagan masofaviy sessiyalar va eski yozuvlar. Ishchi `workers.Run` qulfi ostida bitta nusxada yuradi.
// Hisob amali (`accounts`), rollout (`software`), dastur taqiqi istisnosi (`policy`), dars fayllari (`lessonfiles`) va yozuvlar
// (`recordings`) qadamlari o‘z paketlarida. shortcut: kampus qadami modul (Task 14) ko‘chguncha shu yerda SQL ko‘rinishida.
type Maintenance struct {
	DB  *sql.DB
	Now func() time.Time
	// Lessons muddati o‘tgan darsni `EndLesson` bilan tugatadi. Soat (Now) shu servis bilan bir xil bo‘lishi kerak.
	Lessons *lessons.Service
	// Media nil bo‘lsa ko‘rsatuvlar tekshirilmaydi (Config nil bo‘lsa ham no‘l amal).
	Media *media.Service
	// Files va Recordings nil bo‘lsa mos tozalash o‘tkazib yuboriladi (Nest: FILES_DIR yo‘q).
	Files      *lessonfiles.Store
	Recordings *recordings.Store
	// PackagesDir bo‘sh bo‘lsa eski relizlar tozalanmaydi.
	PackagesDir string
	// Releases nil bo‘lsa kompyuterlar o‘zi yangilanmaydi.
	Releases *software.Releases
	// Every tick oralig‘i (sinov uchun); 0 — MaintenanceInterval.
	Every time.Duration

	lastPurge, lastReleases time.Time // nol qiymat: hali tozalanmagan
}

func (m *Maintenance) now() time.Time {
	if m.Now != nil {
		return m.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Run ishchini "maintenance" qulfi ostida yuritadi; ctx tugaguncha qaytmaydi.
func (m *Maintenance) Run(ctx context.Context) {
	every := cmpOr(m.Every, MaintenanceInterval)
	run(ctx, m.DB, "maintenance", every, nil, func(ctx context.Context) error {
		_, err := m.Tick(ctx, m.now())
		return err
	})
}

func cmpOr(d, fallback time.Duration) time.Duration {
	if d == 0 {
		return fallback
	}
	return d
}

// Tick bitta o‘tish. Yordamchi muddat qadamlari bir-birini to‘xtatmaydi: biri doimiy xato bersa ham dars tugashi, sessiya
// muddati va tozalash ishlayveradi; xato oxirida qaytariladi (Run tick’ni muvaffaqiyatsiz deb biladi).
func (m *Maintenance) Tick(ctx context.Context, now time.Time) (Result, error) {
	var res Result
	var err error
	if res.ExpiredTargets, err = m.expireTargets(ctx, now); err != nil {
		return res, err
	}
	var failures []error
	settle := func(step string, run func() error) {
		if err := run(); err != nil {
			failures = append(failures, err)
			log.Printf("Maintenance step %s failed: %v", step, err)
		}
	}
	settle("accounts", func() (err error) { res.ExpiredAccountTargets, err = m.expireAccountTargets(ctx, now); return })
	settle("rollout", func() error { return m.advanceRollouts(ctx, now) })
	settle("suspensions", func() error { return m.expireSuspensions(ctx, now) })
	settle("campus", func() error { return m.expireCampusActions(ctx, now) })
	settle("media", func() error {
		if m.Media == nil {
			return nil
		}
		return m.Media.ExpireShows(ctx, now)
	})
	if res.EndedLessons, err = m.endOverdueLessons(ctx, now); err != nil {
		return res, err
	}
	if res.ExpiredSessions, err = m.expireSessions(ctx, now); err != nil {
		return res, err
	}
	// Vaqt oldin yoziladi: xatoda (disk to‘la) katta paket har soniyada qayta nusxalanmasin.
	if last := m.lastReleases; m.Releases != nil && (last.IsZero() || now.Before(last) || now.Sub(last) >= purgeEvery) {
		m.lastReleases = now
		settle("releases", func() error { return m.Releases.Tick(ctx, now) })
	}
	// Tozalash og‘ir: daqiqada bir marta. Soat orqaga ketsa (now < oxirgi) ham to‘xtab qolmaydi.
	last := m.lastPurge
	if last.IsZero() || now.Before(last) || now.Sub(last) >= purgeEvery {
		bucket := func(t time.Time) int64 { return t.UnixMilli() / archiveScan.Milliseconds() }
		scanArchive := last.IsZero() || now.Before(last) || bucket(last) != bucket(now)
		packages := 0
		settle("packages", func() (err error) { packages, err = software.Purge(ctx, m.DB, m.PackagesDir, now); return })
		if res.Purged, err = m.purge(ctx, now, scanArchive); err != nil {
			return res, err
		}
		res.Purged += packages
		m.lastPurge = now
	}
	return res, errors.Join(failures...)
}

func (m *Maintenance) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := m.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// correlation `maintenance-${randomUUID()}`.
func correlation() string {
	var b [16]byte
	rand.Read(b[:])
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("maintenance-%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// iso `Date.toISOString()` (audit details ichida).
func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// expireTargets receipt yoki dars tugashi bilan terminal bo‘lgan nishonga tegilmaydi. Ochiq nishonlar (qisman indeks) →
// buyruq muddati; butun commands tarixi skanerlanmaydi.
func (m *Maintenance) expireTargets(ctx context.Context, now time.Time) (int, error) {
	var count int
	err := m.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE command_targets t SET status = 'expired', updated_at = $1, finished_at = $1 FROM commands c
			WHERE c.id = t.command_id AND t.status IN ('pending', 'sent', 'acknowledged') AND c.expires_at <= $1
			RETURNING t.command_id, t.device_id`, now)
		if err != nil {
			return err
		}
		type target struct{ command, device string }
		var expired []target
		var commandIDs []string
		for rows.Next() {
			var e target
			if err := rows.Scan(&e.command, &e.device); err != nil {
				rows.Close()
				return err
			}
			expired = append(expired, e)
			commandIDs = append(commandIDs, e.command)
		}
		rows.Close()
		if err := rows.Err(); err != nil || len(expired) == 0 {
			return err
		}
		count = len(expired)
		type owner struct {
			org, site, lesson, room string
		}
		owners := map[string]owner{}
		rows, err = tx.QueryContext(ctx, `SELECT c.id, c.organization_id, c.site_id, c.lesson_id, l.room_id FROM commands c
			JOIN lessons l ON l.id = c.lesson_id WHERE c.id = ANY($1::uuid[])`, pq.Array(commandIDs))
		if err != nil {
			return err
		}
		var roomIDs []string
		for rows.Next() {
			var id string
			var o owner
			if err := rows.Scan(&id, &o.org, &o.site, &o.lesson, &o.room); err != nil {
				rows.Close()
				return err
			}
			owners[id] = o
			roomIDs = append(roomIDs, o.room)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if err := events.LockRooms(ctx, tx, roomIDs...); err != nil {
			return err
		}
		var rooms []string // birinchi ko‘ringan tartibda
		roomOrg := map[string]string{}
		for _, e := range expired {
			o, ok := owners[e.command]
			if !ok {
				continue
			}
			lesson := o.lesson
			if err := events.Append(ctx, tx, events.Event{OrganizationID: o.org, SiteID: o.site, RoomID: o.room, LessonID: &lesson,
				Type: "command.target_updated", Data: map[string]any{"commandId": e.command, "deviceId": e.device, "status": "expired"}}, now); err != nil {
				return err
			}
			if _, seen := roomOrg[o.room]; !seen {
				rooms = append(rooms, o.room)
			}
			roomOrg[o.room] = o.org
		}
		for _, room := range rooms {
			if err := events.Enqueue(ctx, tx, roomOrg[room], "notify.rooms", map[string]any{"roomIds": []string{room}}, now); err != nil {
				return err
			}
		}
		return nil
	})
	return count, err
}

// endOverdueLessons muddati o‘tgan faol darslar `EndLesson(timeout)` bilan yopiladi. Shu orada o‘qituvchi yopgan bo‘lsa
// (`conflict`) o‘tkazib yuboriladi.
func (m *Maintenance) endOverdueLessons(ctx context.Context, now time.Time) (int, error) {
	rows, err := m.DB.QueryContext(ctx, `SELECT id FROM lessons WHERE status = 'active' AND scheduled_end_at <= $1`, now)
	if err != nil {
		return 0, err
	}
	var overdue []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return 0, err
		}
		overdue = append(overdue, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	ended := 0
	for _, id := range overdue {
		err := m.tx(ctx, func(tx *sql.Tx) error {
			_, err := m.Lessons.EndLesson(ctx, tx, id, "timeout", nil, correlation(), false)
			return err
		})
		var api *httpx.APIError
		switch {
		case err == nil:
			ended++
		case errors.As(err, &api) && api.Code == "conflict":
		default:
			return ended, err
		}
	}
	return ended, nil
}

// expireSessions renew qilinmagan sessiya (control’da lease ham) muddati tugagach yopiladi.
func (m *Maintenance) expireSessions(ctx context.Context, now time.Time) (int, error) {
	var closed int
	err := m.tx(ctx, func(tx *sql.Tx) (err error) {
		closed, err = remotesessions.CloseExpired(ctx, tx, now, correlation())
		return
	})
	return closed, err
}

// purge idempotentlik kalitlari, bajarilgan outbox, eski voqealar, muddati o‘tgan kuzatuvlar va kirish sessiyalari, so‘ng fayllar va yozuvlar. Birinchi xatoda to‘xtaydi
// (lastPurge o‘rnatilmaydi, keyingi tick qayta urinadi).
func (m *Maintenance) purge(ctx context.Context, now time.Time, scanArchive bool) (int, error) {
	total := 0
	for _, q := range []struct {
		query string
		cut   time.Time
	}{
		{`DELETE FROM idempotency_keys WHERE created_at <= $1`, now.Add(-idempotencyRetention)},
		{`DELETE FROM outbox WHERE processed_at IS NOT NULL AND processed_at <= $1`, now.Add(-outboxRetention)},
		{`DELETE FROM events WHERE at <= $1`, now.Add(-eventsRetention)},
		// O‘lgan shlyuz qoldirgan kuzatuv qatorlari (heartbeat muddati o‘tganini o‘zi e’tiborsiz qoldiradi; bu faqat tozalash).
		{`DELETE FROM thumbnail_watches WHERE watched_until <= $1`, now},
		// Brauzer yopilgach cookie qaytib kelmaydi: muddati o‘tgan sessiyani boshqa hech kim o‘chirmaydi.
		{`DELETE FROM auth_sessions WHERE expires_at <= $1`, now},
	} {
		res, err := m.DB.ExecContext(ctx, q.query, q.cut)
		if err != nil {
			return total, err
		}
		n, _ := res.RowsAffected()
		total += int(n)
	}
	// Yozuv hajmi chegarasini faqat shu tozalash ushlaydi: dars fayllaridagi xato uni to‘xtatib qo‘ymasin.
	files, filesErr := m.Files.Purge(ctx, m.DB, now)
	archived, err := m.Recordings.Purge(ctx, m.DB, now, scanArchive)
	return total + files + archived, errors.Join(filesErr, err)
}
