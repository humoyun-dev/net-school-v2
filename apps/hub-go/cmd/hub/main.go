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
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/health"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
	"github.com/humoyun-dev/net-school/apps/hub-go/media"
	"github.com/humoyun-dev/net-school/apps/hub-go/migrate"
	"github.com/humoyun-dev/net-school/apps/hub-go/nestproxy"
	"github.com/humoyun-dev/net-school/apps/hub-go/organization"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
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

// routes sozlamasiz (yozuv va ekran uzatish o‘chiq) yig‘adi; sinovlar shuni ishlatadi.
func routes(db *sql.DB, channels *messageChannels, publicOrigin string, fallback http.Handler) http.Handler {
	return buildRoutes(db, channels, settings{PublicOrigin: publicOrigin}, fallback)
}

// buildRoutes fallback (nil bo‘lishi mumkin) Go ko‘chirmagan yo‘llarni NestJS’ga uzatadi.
func buildRoutes(db *sql.DB, channels *messageChannels, cfg settings, fallback http.Handler) http.Handler {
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
	list = append(list, identity.Routes(identity.Deps{DB: db})...)
	list = append(list, organization.Routes(organization.Deps{DB: db})...)
	list = append(list, devices.Routes(devices.Deps{DB: db})...)
	list = append(list, auditlog.Routes(auditlog.Deps{DB: db})...)
	list = append(list, lessons.Routes(lessons.Deps{DB: db, RecordingEnabled: cfg.RecordingsEnabled})...)
	list = append(list, policy.Routes(policy.Deps{DB: db})...)
	list = append(list, media.Routes(media.Deps{DB: db, Config: cfg.Media, PublicOrigin: cfg.PublicOrigin})...)
	if channels != nil {
		list = append(list,
			httpx.Route{Method: "POST", Pattern: "/api/v1/device/commands/{commandId}/receipt", Device: true, Handle: serve(receiptHandler(db))},
			httpx.Route{Method: "GET", Pattern: "/api/v1/device/messages/ws", Device: true, Handle: serve(channels.stream(db))})
	}
	return httpx.Mux(db, cfg.PublicOrigin, list, fallback)
}

func serve(h http.HandlerFunc) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) { h(c.W, c.R) }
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
	var channels *messageChannels
	if os.Getenv("HUB_MESSAGE_PROTOTYPE") == "1" {
		// Xona tasdiqlari to‘lqin bilan keladi. Keyingi xabarda tayyor PG ulanishlarini qayta ishlatamiz.
		const poolSize = 16
		db.SetMaxOpenConns(poolSize)
		db.SetMaxIdleConns(poolSize)
		listener := pq.NewListener(dsn, time.Second, 10*time.Second, nil)
		defer listener.Close()
		stop := context.AfterFunc(ctx, func() { listener.Close() })
		defer stop()
		if err := listener.Listen("ns_message_target"); err != nil {
			return errors.New("xabar kanali uchun PostgreSQL LISTEN ochilmadi")
		}
		channels = &messageChannels{devices: make(map[string]map[chan struct{}]string)}
		closeControl, err := channels.startControl(ctx, db)
		if err != nil {
			return fmt.Errorf("xabar shlyuzi uchun nazorat ulanishi ochilmadi: %w", err)
		}
		defer closeControl()
		stopPolling := channels.startReconciler(ctx, db)
		defer stopPolling()
		go channels.listen(listener.Notify)
	}
	fallback, err := nestFallback(os.Getenv("HUB_NEST_UPSTREAM"), os.Getenv("HUB_NEST_CA"))
	if err != nil {
		return err
	}
	cfg, err := loadSettings(os.Getenv)
	if err != nil {
		return err
	}
	server := &http.Server{
		Addr: addr, Handler: buildRoutes(db, channels, cfg, fallback),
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

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
