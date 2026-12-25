// Hub mahalliy PostgreSQL holatini HTTPS orqali ko‘rsatadi.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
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
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/accounts"
	"github.com/humoyun-dev/net-school/apps/hub-go/auditlog"
	"github.com/humoyun-dev/net-school/apps/hub-go/campus"
	"github.com/humoyun-dev/net-school/apps/hub-go/commands"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/enrollments"
	"github.com/humoyun-dev/net-school/apps/hub-go/events"
	"github.com/humoyun-dev/net-school/apps/hub-go/eventsapi"
	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/health"
	"github.com/humoyun-dev/net-school/apps/hub-go/helprequests"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/env"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessonfiles"
	"github.com/humoyun-dev/net-school/apps/hub-go/lessons"
	"github.com/humoyun-dev/net-school/apps/hub-go/media"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/migrate"
	"github.com/humoyun-dev/net-school/apps/hub-go/nestproxy"
	"github.com/humoyun-dev/net-school/apps/hub-go/organization"
	"github.com/humoyun-dev/net-school/apps/hub-go/policy"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/recordings"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
	"github.com/humoyun-dev/net-school/apps/hub-go/routeusage"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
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
	// MeshCentral (MESHCENTRAL_URL berilganda): control ulanishi, Port, shlyuz va MeshAgent manbai; aks holda nil.
	client  *meshcentral.Client
	mesh    *remotesessions.Mesh
	gateway *gateway.Gateway
	agents  devices.MeshAgentSource
	remote  *remotesessions.Service
	// routes buildRoutes yig‘gan to‘liq ro‘yxat: TestRouteCoverage uni v1 shartnomasi bilan solishtiradi.
	routes []httpx.Route
	// classify buildRoutes’dan: route_usage jurnali uchun so‘rov → (yo‘l naqshi, fallback).
	classify func(*http.Request) (string, bool)
}

func newServices(db *sql.DB, cfg settings) (*services, error) {
	svc := &services{rooms: &events.Rooms{}, thumbs: thumbnails.New(thumbnails.Deps{DB: db, PublicOrigin: cfg.PublicOrigin}),
		mesh: &remotesessions.Mesh{}}
	if cfg.Media != nil {
		svc.signal = media.NewSignal(*cfg.Media)
	}
	svc.remote = &remotesessions.Service{DB: db, Mesh: svc.mesh}
	if m := cfg.Mesh; m != nil {
		opts := meshcentral.Options{URL: m.URL, Username: m.Username, Password: m.Password, CA: m.CA}
		admin := opts
		admin.RequestTimeout = 3 * time.Second
		client, err := meshcentral.NewClient(admin)
		if err != nil {
			return nil, err
		}
		origin := meshcentral.HTTPSOrigin(m.URL)
		svc.client, svc.agents = client, meshcentral.AgentSource{Options: opts}
		svc.mesh.InstanceID = m.InstanceID
		svc.mesh.Factory = func(sites map[string]meshcentral.SiteScope) meshcentral.Port {
			return meshcentral.NewDeviceManagement(client, sites)
		}
		svc.gateway = gateway.New(gateway.Options{
			// Viewer sahifasidagi host’lar brauzer ko‘radigan shlyuz host’iga almashtiriladi; viewer faqat panel ichida ochiladi.
			Upstream: &meshcentral.ViewerUpstream{Admin: client, Endpoint: meshcentral.Endpoint{Origin: origin, TLS: client.TLSConfig()},
				PublicHost: strings.TrimPrefix(m.GatewayOrigin, "https://"), PanelOrigin: cfg.PublicOrigin},
			UpstreamOrigin: origin, UpstreamTLS: client.TLSConfig(), PublicOrigin: m.GatewayOrigin, FrameAncestor: cfg.PublicOrigin,
		})
		svc.remote.Gateway = svc.gateway
		svc.gateway.OnSessionEnded(svc.remote.CloseEnded)
	} else {
		svc.mesh.InstanceID = "local"
	}
	return svc, nil
}

// meshConnected healthz `mesh`: nil — disabled.
func (svc *services) meshConnected() func() bool {
	if svc.client == nil {
		return nil
	}
	return svc.client.Connected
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
	svc, _ := newServices(db, cfg)
	return buildRoutes(db, channels, cfg, fallback, svc)
}

// buildRoutes fallback (nil bo‘lishi mumkin) Go ko‘chirmagan yo‘llarni NestJS’ga uzatadi.
func buildRoutes(db *sql.DB, channels *commands.Channels, cfg settings, fallback http.Handler, svc *services) http.Handler {
	check := health.Handler(db, svc.meshConnected(), cfg.Central != nil, time.Now)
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
	list = append(list, devices.Routes(devices.Deps{DB: db, RecordingEnabled: cfg.RecordingsEnabled, Mesh: svc.mesh, MeshAgents: svc.agents})...)
	list = append(list, remotesessions.Routes(svc.remote)...)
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
	list = append(list, power.Routes(power.Deps{DB: db, Mesh: svc.mesh})...)
	list = append(list, accounts.Routes(accounts.Deps{DB: db})...)
	list = append(list, software.Routes(software.Deps{DB: db, Config: cfg.Software})...)
	list = append(list, campus.Routes(campus.Deps{DB: db, PackagesDir: cfg.packagesDir(), TrustedProxies: cfg.TrustedProxies})...)
	// Gibrid rejim: Go’da MeshCentral yo‘q, orqadagi NestJS esa fon ishchilari egasi. nestOwned yo‘llari ro‘yxatga olinmaydi va
	// NestJS’ga uzatiladi. `go` egasida uzatilmaydi: masalan sessiyaning remote.revoke qatori bajarilmay qolardi.
	served := list
	if fallback != nil && cfg.Mesh == nil && !cfg.WorkersGo {
		served = slices.DeleteFunc(slices.Clone(list), nestOwned)
	}
	svc.routes, svc.classify = list, routeusage.Classifier(served, list, cfg.WebDir != "")
	return httpx.Mux(db, cfg.PublicOrigin, served, fallback)
}

// nestOwned gibrid rejimda (ishchilar egasi nest) NestJS xizmat qiladigan yo‘llar:
//   - mesh-* va remote-sessions: MeshCentral faqat NestJS’da;
//   - power-actions va power-schedules: preview onlayn sonlari va ijro (PowerWorker) MeshCentral’ga bog‘liq;
//   - software/* va helper software-action/packages: paket fayllari, noshirlar va reliz kaliti NestJS sozlamasida,
//     rollout’ni NestJS maintenance suradi;
//   - campus/packages: markaz paketlari shu NestJS omboridan beriladi.
//
// Qolganlari (jumladan account-actions) Go’da: faqat baza, muddatini NestJS maintenance tugatadi.
func nestOwned(r httpx.Route) bool {
	for _, part := range []string{"/mesh-", "remote-sessions", "/power-", "/software", "/device/helper/packages/", "/campus/packages/"} {
		if strings.Contains(r.Pattern, part) {
			return true
		}
	}
	return false
}

// packagesDir paket ombori; PACKAGES_DIR berilmagan bo‘lsa bo‘sh.
func (s settings) packagesDir() string {
	if s.Software == nil {
		return ""
	}
	return s.Software.Dir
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
		DB:          db,
		PackagesDir: cfg.packagesDir(),
		Lessons:     &lessons.Service{DB: db, RecordingEnabled: cfg.RecordingsEnabled},
		Media:       &media.Service{DB: db, Config: cfg.Media, Rooms: rooms, PublicOrigin: cfg.PublicOrigin},
		Recordings:  cfg.recordingsStore(),
		Files:       cfg.filesStore(),
	}
	if c := cfg.Software; c != nil && c.ReleasesDir != "" && c.UpdateKey != "" {
		m.Releases = &software.Releases{Service: software.Service{DB: db, Config: c}, Dir: c.ReleasesDir}
	}
	return m
}

// warnUnsyncedCampus join qilingan hub’da CENTRAL_URL berilmasa: `go` egasida NestJS ham sinxronlamaydi.
func warnUnsyncedCampus(ctx context.Context, db *sql.DB) {
	var joined bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM central_link)`).Scan(&joined); err == nil && joined {
		log.Print("WARNING: this hub is joined to a central hub but CENTRAL_URL is not set: nothing syncs with it while Go owns the workers")
	}
}

// newSchool kampus tomoni: markaz amallari panel yo‘llari bilan bir xil sozlamali xizmatlarda bajariladi.
func newSchool(db *sql.DB, cfg settings, svc *services) (*campus.School, error) {
	return campus.NewSchool(campus.SchoolDeps{
		DB:       db,
		Power:    &power.Service{DB: db, Mesh: svc.mesh},
		Policy:   &policy.Service{DB: db, FilesDir: cfg.FilesDir, Extensions: cfg.Extensions},
		Software: &software.Service{DB: db, Config: cfg.Software},
	}, *cfg.Central)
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

// relay LISTEN xabarlarini tarqatadi. Bitta sikl hamma xonaga xizmat qiladi, shuning uchun bu yerda hech narsa kutilmaydi.
type relay struct {
	wakeAll, kick    func()
	room, drop, wake func(string)
}

func (r relay) run(notifications <-chan *pq.Notification) {
	for n := range notifications {
		switch {
		case n == nil: // LISTEN qayta ulandi: orada yo‘qolgan ishoralar o‘rniga hamma navbat qayta o‘qiladi
			r.wakeAll()
			r.kick()
		case n.Channel == workers.OutboxChannel:
			r.kick()
		case n.Channel == workers.RoomsChannel:
			r.room(n.Extra)
		case n.Channel == remotesessions.ClosedChannel:
			// Shlyuz brauzerga close kadri yozadi: osilgan brauzerda bu kutadi va boshqa xonalarning buyruqlari to‘xtab qolardi.
			go r.drop(n.Extra)
		default:
			r.wake(n.Extra)
		}
	}
}

func run(ctx context.Context) error {
	cert, key := os.Getenv("TLS_CERT_FILE"), os.Getenv("TLS_KEY_FILE")
	dsn, err := env.Read(os.Getenv, "DATABASE_URL")
	if err != nil {
		return err
	}
	if cert == "" || key == "" || dsn == "" {
		return errors.New("TLS_CERT_FILE, TLS_KEY_FILE va DATABASE_URL talab qilinadi")
	}
	_, stopPprof, err := startPprof(os.Getenv("HUB_PPROF_ADDR"))
	if err != nil {
		return err
	}
	defer stopPprof()
	// sql.Open parse xatosini birinchi ulanishga qoldiradi va u butun DSN’ni (parol bilan) logga yozardi.
	connector, err := pq.NewConnector(dsn)
	if err != nil {
		return errors.New("DATABASE_URL yaroqsiz")
	}
	db := sql.OpenDB(connector)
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
	svc, err := newServices(db, cfg)
	if err != nil {
		return err
	}
	var gwAddr string
	if svc.gateway != nil {
		channelNames = append(channelNames, remotesessions.ClosedChannel)
		if gwAddr, err = gatewayAddr(addr, cfg.Mesh.GatewayPort); err != nil {
			return err
		}
	} else if cfg.WorkersGo {
		// NestJS’ning MeshCentral sozlamasini Go bilmaydi: shlyuzsiz Go remote.revoke qatorlarini olmaydi, ular kutib qoladi.
		log.Print("WARNING: HUB_WORKERS_OWNER=go without MESHCENTRAL_URL: remote.revoke rows stay unprocessed and power targets " +
			"fail as upstream_unavailable; do not configure MeshCentral on NestJS while Go owns the workers")
	}
	if err := listen(listener, 10*time.Second, channelNames...); err != nil {
		return err
	}
	svc.thumbs.Start(ctx)
	defer svc.close()
	if svc.client != nil {
		// Hub MeshCentral’siz ham ishga tushadi va fonda ulanadi (mesh.ts keepConnected).
		meshCtx, stopMesh := context.WithCancel(ctx)
		meshDone := make(chan struct{})
		go func() {
			defer close(meshDone)
			meshcentral.KeepConnected(meshCtx, svc.client, time.Second, 30*time.Second)
		}()
		defer func() { stopMesh(); <-meshDone; svc.client.Close() }()
	}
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
		if svc.gateway != nil {
			outbox.HandleRevoke(svc.gateway.Close)
			// Shlyuz xotirasi bo‘sh: yangi sessiya ochilishidan oldin eski sessiyalar DB’da yopiladi, principal’lar fonda tozalanadi.
			rec := &remotesessions.Reconciler{DB: db, Principals: meshcentral.Principals{Client: svc.client}}
			rec.Startup(ctx)
			recCtx, stopRec := context.WithCancel(ctx)
			recDone := make(chan struct{})
			go func() { defer close(recDone); rec.Run(recCtx) }()
			defer func() { stopRec(); <-recDone }()
		}
		maintenance := newMaintenance(db, cfg, rooms)
		powerWorker := &workers.Power{DB: db, Mesh: svc.mesh}
		if svc.client != nil {
			powerWorker.Connected = svc.client.Connected
		}
		workerCtx, stopWorkers := context.WithCancel(ctx)
		var running sync.WaitGroup
		running.Go(func() { outbox.Run(workerCtx) })
		running.Go(func() { maintenance.Run(workerCtx) })
		running.Go(func() { powerWorker.Run(workerCtx) })
		var school *campus.School
		// Avval ishchilar (yangi yuklash boshlanmaydi), keyin fon yuklashlari; qulf ulanishi yopilgach baza yopiladi.
		defer func() {
			stopWorkers()
			running.Wait()
			if school != nil {
				school.Close()
			}
		}()
		// Kampus sinxronlashi ham ishchi: `nest` egasida (gibrid ham) uni NestJS bajaradi.
		if cfg.Central != nil {
			if school, err = newSchool(db, cfg, svc); err != nil {
				return err
			}
			running.Go(func() { workers.Campus(workerCtx, db, cfg.CampusSync, school.Tick) })
		} else {
			warnUnsyncedCampus(ctx, db)
		}
	}
	go relay{
		wakeAll: func() { channels.WakeAll(); svc.rooms.WakeAll() },
		kick: func() {
			if outbox != nil {
				outbox.Kick()
			}
		},
		room: func(id string) { svc.rooms.Wake(id) },
		drop: func(id string) { svc.gateway.Drop(id) },
		wake: channels.Wake,
	}.run(listener.Notify)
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
	// Har so‘rov sanaladi (panel, API va uzatiladiganlar): o‘chirish darvozasi shu jurnalga tayanadi.
	usage := routeusage.New(cfg.HubName)
	handler = usage.Wrap(handler, svc.classify)
	socket, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	// Boshlang‘ich xulosa so‘rov qabul qilishdan oldin; final=true server so‘rovlarni tugatgach (defer tartibi).
	defer usage.Start(routeusage.Interval)()
	server := &http.Server{
		Addr: addr, Handler: handler,
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadTimeout:       10 * time.Second,
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       30 * time.Second,
	}
	defer server.Close()
	done := make(chan error, 2)
	go func() { done <- server.ServeTLS(socket, cert, key) }()
	if svc.gateway != nil {
		// Shlyuz (8444) API bilan bir xil sertifikat va host’da; upstream kutishi 30 s bo‘lgani uchun yozish muddati yo‘q.
		gw := gatewayServer(gwAddr, svc.gateway)
		gw.BaseContext = func(net.Listener) context.Context { return ctx }
		defer func() { svc.gateway.Shutdown(); gw.Close() }()
		go func() { done <- gw.ListenAndServeTLS(cert, key) }()
	}
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return server.Shutdown(drain)
	}
}

// gatewayServer shlyuz tinglovchisi: faqat HTTP/1.1 (NestJS’ning Node https serveri kabi; WS upgrade HTTP/2’da yo‘q), upstream
// kutishi 30 s bo‘lgani uchun yozish muddati yo‘q.
func gatewayServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{Addr: addr, Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second,
		TLSConfig:    &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"}},
		TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){}}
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
	if handled, code := command(os.Args[1:]); handled || code != 0 {
		if !handled {
			fmt.Fprintln(os.Stderr, "usage: hub (no arguments; configuration comes from the environment)")
		}
		os.Exit(code)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
