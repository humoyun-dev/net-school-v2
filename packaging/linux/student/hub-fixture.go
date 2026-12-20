// Faqat paket sinovi uchun. Loopback TLS hub har bir status PUT ga 204 yoki 503 qaytaradi.
package main

import (
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/device/helper/lock-state", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"locked":false,"leaseSeconds":30}`)
	})
	mux.HandleFunc("PUT /api/v1/device/helper/status", func(w http.ResponseWriter, r *http.Request) {
		var report struct{ Version string }
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536)).Decode(&report); err != nil ||
			report.Version == "" || r.Header.Get("X-Ns-Signer") != "helper" || r.Header.Get("X-Ns-Signature") == "" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		status := http.StatusNoContent
		if _, err := os.Stat("reject"); !errors.Is(err, os.ErrNotExist) {
			status = http.StatusServiceUnavailable
		}
		w.WriteHeader(status)
		log.Printf("PUT status: %d", status)
	})
	s := httptest.NewUnstartedServer(mux)
	s.Config.ReadHeaderTimeout = 3 * time.Second
	s.StartTLS()
	defer s.Close()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Certificate().Raw})
	if err := os.WriteFile("hub.pem", cert, 0600); err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile("origin", []byte(s.URL), 0600); err != nil {
		log.Fatal(err)
	}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, os.Interrupt)
	<-stop
}
