// Hub mahalliy PostgreSQL holatini HTTPS orqali ko‘rsatadi.
package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/auditlog"
	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/enrollments"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/eventsapi"
	"github.com/humoyun-dev/net-school/apps/hub-go/health"
	"github.com/humoyun-dev/net-school/apps/hub-go/helprequests"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessonfiles"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
	"github.com/humoyun-dev/net-school/apps/hub-go/media"
	"github.com/humoyun-dev/net-school/apps/hub-go/migrate"
	"github.com/humoyun-dev/net-school/apps/hub-go/nestproxy"
	"github.com/humoyun-dev/net-school/apps/hub-go/organization"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/recordings"
	"github.com/humoyun-dev/net-school/apps/hub-go/thumbnails"
	"github.com/humoyun-dev/net-school/apps/hub-go/web"
	"github.com/humoyun-dev/net-school/apps/hub-go/workers"
	"github.com/lib/pq"
)

// Health ishlovchisining qisqa JSON javobini yig‘amiz va httpx.SendJSON orqali yuboramiz.
type healthResponse struct {
	bytes.Buffer
	headers http.Header
	status  int
}

func (res *healthResponse) Header() http.Header    { return res.headers }
func (res *healthResponse) WriteHeader(status int) { res.status = status }

// services jarayon xotirasidagi holat: ularni run() ishga tushiradi va to‘xtatadi, yo‘llar esa shu nusxalarni ishlatadi.
type services struct {
	rooms  *events.Rooms   // /events kutuvchilari (ns_notify_rooms ishorasi uyg‘otadi)
	thumbs *thumbnails.Hub // miniatura do‘koni, kuzatuv va soketlar
	signal *media.Signal   // /rtc tunnellari (ekran uzatish yoqilgan bo‘lsa)
}

func newServices(db *sql.DB, cfg settings) *services {
	svc := &services{rooms: &events.Rooms{}, thumbs: thumbnails.New(thumbnails.Deps{DB: db, PublicOrigin: cfg.PublicOrigin})}
	if cfg.Media != nil {
		svc.signal = media.NewSignal(*cfg.Media)
	}
	return svc
}

func (svc *services) close() {
	svc.thumbs.Close()
	if svc.signal != nil {
		svc.signal.Close()
	}
}

// routes sozlamasiz (yozuv va ekran uzatish o‘chiq) yig‘adi; sinovlar shuni ishlatadi.
func routes(db *sql.DB, channels *commands.Channels, publicOrigin string, fallback http.Handler) http.Handler {
	cfg := settings{PublicOrigin: publicOrigin}
	return buildRoutes(db, channels, cfg, fallback, newServices(db, cfg))
}

// buildRoutes fallback (nil bo‘lishi mumkin) Go ko‘chirmagan yo‘llarni NestJS’ga uzatadi.
func buildRoutes(db *sql.DB, channels *commands.Channels, cfg settings, fallback http.Handler, svc *services) http.Handler {
	check := health.Handler(db, nil, false, time.Now)
	list := []httpx.Route{
		{Method: "GET", Pattern: "/api/v1/healthz", Public: true, Handle: func(c *httpx.Ctx) {
			ctx, cancel := context.WithTimeout(c.R.Context(), 3*time.Second)
			defer cancel()
			res := healthResponse{headers: make(http.Header)}
			check(&res, c.R.WithContext(ctx))
			httpx.SendJSON(c.W, c.R, res.status, json.RawMessage(bytes.TrimSuffix(res.Bytes(), []byte("\n"))))
		}},
	}
	list = append(list, identity.Routes(identity.Deps{DB: db, TrustedProxies: cfg.TrustedProxies})...)
	list = append(list, organization.Routes(organization.Deps{DB: db})...)
	list = append(list, devices.Routes(devices.Deps{DB: db, RecordingEnabled: cfg.RecordingsEnabled})...)
	list = append(list, enrollments.Routes(enrollments.Deps{DB: db, TrustedProxies: cfg.TrustedProxies})...)
	list = append(list, auditlog.Routes(auditlog.Deps{DB: db})...)
	list = append(list, lessons.Routes(lessons.Deps{DB: db, RecordingEnabled: cfg.RecordingsEnabled})...)
	list = append(list, policy.Routes(policy.Deps{DB: db, FilesDir: cfg.FilesDir, Extensions: cfg.Extensions})...)
	list = append(list, helprequests.Routes(helprequests.Deps{DB: db})...)
	list = append(list, lessonfiles.Routes(lessonfiles.Deps{DB: db, Store: cfg.filesStore(), Commands: &commands.Service{DB: db}})...)
	list = append(list, recordings.Routes(recordings.Deps{DB: db, Store: cfg.recordingsStore()})...)
	list = append(list, media.Routes(media.Deps{DB: db, Config: cfg.Media, PublicOrigin: cfg.PublicOrigin, Signal: svc.signal})...)
	list = append(list, eventsapi.Routes(eventsapi.Deps{DB: db, Rooms: svc.rooms})...)
	list = append(list, thumbnails.Routes(thumbnails.Deps{DB: db, PublicOrigin: cfg.PublicOrigin, Hub: svc.thumbs})...)
	list = append(list, commands.Routes(commands.Deps{DB: db, Channels: channels})...)
	return httpx.Mux(db, cfg.PublicOrigin, list, fallback)
}

// filesStore dars fayllari ombori; FILES_DIR bo‘sh bo‘lsa nil (fayl yo‘llari `capability_unavailable`, tozalash o‘tkazib yuboriladi).
func (s settings) filesStore() *lessonfiles.Store {
	if s.FilesDir == "" {
		return nil
	}
	return &lessonfiles.Store{Dir: s.FilesDir, MaxBytes: s.FilesMaxBytes, QuotaBytes: s.FilesQuotaBytes, RetentionDays: s.FilesRetentionDays}
}

// recordingsStore yozuvlar arxivi (config.ts `recordings` har doim bor); yo‘l o‘rnatilmagan sinov sozlamasida (bo‘sh papka) nil.
func (s settings) recordingsStore() *recordings.Store {
	if s.RecordingsDir == "" {
		return nil
	}
	return &recordings.Store{Dir: s.RecordingsDir, RetentionDays: s.RecordingsRetentionDays, QuotaBytes: s.RecordingsQuotaBytes,
		MaxSegmentBytes: s.RecordingsMaxSegment, CaptureEnabled: s.RecordingsEnabled}
}

// newMaintenance maintenance ishchisi: dars va ko‘rsatuv servislari HTTP yo‘llari bilan bir xil sozlamada.
func newMaintenance(db *sql.DB, cfg settings, rooms media.RoomService) *workers.Maintenance {
	m := &workers.Maintenance{
		DB:         db,
		Lessons:    &lessons.Service{DB: db, RecordingEnabled: cfg.RecordingsEnabled},
		Media:      &media.Service{DB: db, Config: cfg.Media, Rooms: rooms, PublicOrigin: cfg.PublicOrigin},
		Recordings: cfg.recordingsStore(),
		Files:      cfg.filesStore(),
	}
	return m
}

// nestFallback HUB_NEST_UPSTREAM berilsa ko‘chirilmagan yo‘llarni uzatuvchi ishlovchi qaytaradi; bo‘sh bo‘lsa nil (404).
// Upstream berilib, CA berilmasa hub ishga tushmaydi: TLS tekshiruvi hech qachon o‘chirilmaydi.
func nestFallback(upstream, caFile string) (http.Handler, error) {
	if upstream == "" {
		return nil, nil
	}
	target, err := url.Parse(upstream)
	if err != nil {
		return nil, errors.New("HUB_NEST_UPSTREAM yaroqsiz")
	}
	return nestproxy.New(target, caFile)
}

func run(ctx context.Context) error {
	cert, key := os.Getenv("TLS_CERT_FILE"), os.Getenv("TLS_KEY_FILE")
	dsn := os.Getenv("DATABASE_URL")
	if cert == "" || key == "" || dsn == "" {
		return errors.New("TLS_CERT_FILE, TLS_KEY_FILE va DATABASE_URL talab qilinadi")
	}
	if os.Getenv("MESHCENTRAL_URL") != "" || os.Getenv("CENTRAL_URL") != "" {
		return errors.New("bu prototip faqat mustaqil hub rejimida ishlaydi")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return errors.New("DATABASE_URL yaroqsiz")
	}
	defer db.Close()
	// Standart o‘chiq: hozircha NestJS ishga tushishda migratsiya qiladi. Ikkala migrator bir xil jurnalni yuritadi.
	if os.Getenv("HUB_MIGRATE") == "1" {
		dir := os.Getenv("HUB_MIGRATIONS_DIR")
		if dir == "" {
			return errors.New("HUB_MIGRATE=1 uchun HUB_MIGRATIONS_DIR (apps/api/drizzle) kerak")
		}
		if err := migrate.Up(ctx, db, dir); err != nil {
			return fmt.Errorf("migratsiya: %w", err)
		}
	}

	addr := os.Getenv("HUB_ADDR")
	if addr == "" {
		addr = "127.0.0.1:9443"
	}
	cfg, err := loadSettings(os.Getenv)
	if err != nil {
		return err
	}
	// Qurilma tasdiqlari to‘lqin bilan keladi. Keyingi so‘rovda tayyor PG ulanishlarini qayta ishlatamiz.
	const poolSize = 16
	db.SetMaxOpenConns(poolSize)
	db.SetMaxIdleConns(poolSize)
	if err := checkDatabase(ctx, db); err != nil {
		return err
	}
	// Buyruq navbati va outbox ishoralari (0046_message_notify.sql) uchun alohida LISTEN ulanishi.
	listener := pq.NewListener(dsn, time.Second, 10*time.Second, func(event pq.ListenerEventType, err error) {
		if event == pq.ListenerEventConnectionAttemptFailed || event == pq.ListenerEventDisconnected {
			log.Printf("PostgreSQL LISTEN ulanishi: %v", err)
		}
	})
	defer listener.Close()
	stop := context.AfterFunc(ctx, func() { listener.Close() })
	defer stop()
	channelNames := []string{commands.TargetChannel, workers.DevicesChannel, workers.RoomsChannel}
	if cfg.WorkersGo {
		channelNames = append(channelNames, workers.OutboxChannel)
	}
	if err := listen(listener, 10*time.Second, channelNames...); err != nil {
		return err
	}
	svc := newServices(db, cfg)
	svc.thumbs.Start(ctx)
	defer svc.close()
	// /events kutuvchilarini bitta so‘rovchi tekshiradi (kutuvchilar soniga bog‘liq emas).
	pollCtx, stopPoll := context.WithCancel(ctx)
	pollDone := make(chan struct{})
	go func() { defer close(pollDone); eventsapi.Poll(pollCtx, db, svc.rooms, cfg.eventsPoll()) }()
	defer func() { stopPoll(); <-pollDone }()
	channels := &commands.Channels{}
	closeControl, err := channels.StartControl(ctx, db)
	if err != nil {
		return fmt.Errorf("WSS shlyuzi uchun nazorat ulanishi ochilmadi: %w", err)
	}
	defer closeControl()
	stopPolling := channels.StartReconciler(ctx, db)
	defer stopPolling()
	var outbox *workers.Outbox
	if cfg.WorkersGo {
		var rooms media.RoomService // nil: ekran uzatish o‘chiq, media.close no‘l amal
		if cfg.Media != nil {
			rooms = &media.HTTPRooms{Config: *cfg.Media}
		}
		outbox = workers.NewOutbox(db, rooms)
		maintenance := newMaintenance(db, cfg, rooms)
		workerCtx, stopWorkers := context.WithCancel(ctx)
		done := make(chan struct{}, 2)
		go func() { defer func() { done <- struct{}{} }(); outbox.Run(workerCtx) }()
		go func() { defer func() { done <- struct{}{} }(); maintenance.Run(workerCtx) }()
		defer func() { stopWorkers(); <-done; <-done }() // qulf ulanishi yopilgach baza yopiladi
	}
	go func() {
		for n := range listener.Notify {
			switch {
			case n == nil: // LISTEN qayta ulandi: orada yo‘qolgan ishoralar o‘rniga hamma navbat qayta o‘qiladi
				channels.WakeAll()
				svc.rooms.WakeAll()
				if outbox != nil {
					outbox.Kick()
				}
			case n.Channel == workers.OutboxChannel:
				if outbox != nil {
					outbox.Kick()
				}
			case n.Channel == workers.RoomsChannel:
				svc.rooms.Wake(n.Extra)
			default:
				channels.Wake(n.Extra)
			}
		}
	}()
	fallback, err := nestFallback(os.Getenv("HUB_NEST_UPSTREAM"), os.Getenv("HUB_NEST_CA"))
	if err != nil {
		return err
	}
	handler := buildRoutes(db, channels, cfg, fallback, svc)
	if cfg.WebDir != "" {
		if handler, err = web.New(web.Config{Dir: cfg.WebDir, GatewayOrigin: cfg.GatewayOrigin}, handler); err != nil {
			return err
		}
	}
	server := &http.Server{
		Addr: addr, Handler: handler,
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadTimeout:       10 * time.Second,
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       30 * time.Second,
	}
	defer server.Close()
	done := make(chan error, 1)
	go func() { done <- server.ListenAndServeTLS(cert, key) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return server.Shutdown(drain)
	}
}

// checkDatabase LISTEN’dan oldin: pq.Listener baza yetib bo‘lmasa jim va cheksiz kutadi. Ulanish 10 soniyada tekshiriladi,
// WSS sessiyalari jadvali va shlyuz ketma-ketligi (0045/0046 migratsiyalari) bo‘lmasa hub aniq xabar bilan chiqadi.
func checkDatabase(ctx context.Context, db *sql.DB) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var ready bool
	if err := db.QueryRowContext(ctx, `SELECT to_regclass('ns_message_sessions') IS NOT NULL
		AND to_regclass('ns_message_gateway_seq') IS NOT NULL`).Scan(&ready); err != nil {
		return fmt.Errorf("PostgreSQL’ga ulanib bo‘lmadi (DATABASE_URL): %w", err)
	}
	if !ready {
		return errors.New("ns_message_sessions yoki ns_message_gateway_seq yo‘q: apps/api/drizzle 0045/0046 migratsiyalarini qo‘llang (NestJS ishga tushishi yoki HUB_MIGRATE=1)")
	}
	return nil
}

// listen kanallarni ochadi; Listen ulanish tiklanguncha kutgani uchun muddat bilan cheklanadi.
func listen(l *pq.Listener, timeout time.Duration, channels ...string) error {
	done := make(chan error, 1)
	go func() {
		for _, name := range channels {
			if err := l.Listen(name); err != nil {
				done <- fmt.Errorf("PostgreSQL LISTEN %s ochilmadi: %w", name, err)
				return
			}
		}
		done <- nil
	}()
	select {
	case err := <-done:
		return err
	case <-time.After(timeout):
		l.Close()
		return fmt.Errorf("PostgreSQL LISTEN %s ichida ochilmadi", timeout)
	}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
