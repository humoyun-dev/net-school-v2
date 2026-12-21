// Hub mahalliy PostgreSQL holatini HTTPS orqali ko‘rsatadi.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/health"
	"github.com/lib/pq"
)

const correlationHeader = "X-Correlation-Id"

var validID = regexp.MustCompile(`^[A-Za-z0-9-]{8,64}$`)

func correlationID(header http.Header) string {
	if values := header.Values(correlationHeader); len(values) == 1 && validID.MatchString(values[0]) {
		return values[0]
	}
	var id [16]byte
	rand.Read(id[:])
	id[6] = (id[6] & 0x0f) | 0x40
	id[8] = (id[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

// Health ishlovchisining qisqa JSON javobini yig‘amiz: HEAD ham GET tanasining uzunligi va ETag qiymatini oladi.
type healthResponse struct {
	bytes.Buffer
	headers http.Header
	status  int
}

func (res *healthResponse) Header() http.Header    { return res.headers }
func (res *healthResponse) WriteHeader(status int) { res.status = status }

func hasToken(header http.Header, key, token string) bool {
	for _, line := range header.Values(key) {
		for part := range strings.SplitSeq(line, ",") {
			if strings.TrimSpace(part) == token {
				return true
			}
		}
	}
	return false
}

func sendJSON(w http.ResponseWriter, r *http.Request, status int, body []byte) {
	// Express bilan bir xil kuchsiz ETag: tana uzunligi va SHA-1 qiymati.
	sum := sha1.Sum(body)
	tag := fmt.Sprintf(`W/"%x-%s"`, len(body), base64.RawStdEncoding.EncodeToString(sum[:]))
	w.Header().Set("ETag", tag)
	if status == http.StatusOK && !hasToken(r.Header, "Cache-Control", "no-cache") &&
		(strings.Join(r.Header.Values("If-None-Match"), ",") == "*" ||
			hasToken(r.Header, "If-None-Match", tag) || hasToken(r.Header, "If-None-Match", strings.TrimPrefix(tag, "W/"))) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		w.Write(body)
	}
}

func routes(db *sql.DB, channels *messageChannels) http.Handler {
	check := health.Handler(db, nil, false, time.Now)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/me", profileHandler(db))
	mux.HandleFunc("/api/v1/healthz", func(w http.ResponseWriter, r *http.Request) {
		id := correlationID(r.Header)
		w.Header().Set(correlationHeader, id)
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			body := fmt.Appendf(nil, `{"error":{"code":"not_found","message":"Not found","correlationId":%q}}`, id)
			sendJSON(w, r, http.StatusNotFound, body)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		res := healthResponse{headers: make(http.Header)}
		check(&res, r.WithContext(ctx))
		sendJSON(w, r, res.status, bytes.TrimSuffix(res.Bytes(), []byte("\n")))
	})
	if channels != nil {
		mux.HandleFunc("/api/v1/device/commands/{commandId}/receipt", receiptHandler(db))
		mux.HandleFunc("/api/v1/device/messages/ws", channels.stream(db))
	}
	return mux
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
	server := &http.Server{
		Addr: addr, Handler: routes(db, channels),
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
