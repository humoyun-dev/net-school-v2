package main

import (
	"errors"
	"log"
	"net"
	"net/http"
	"net/http/pprof"
	"time"
)

// startPprof HUB_PPROF_ADDR berilsa CPU profil tinglovchisini ochadi (scripts/migration/profile-capture.sh shundan o‘qiydi).
// Alohida port va faqat loopback IP: hubning ochiq portida profil yo‘llari yo‘q. Bo‘sh qiymat — o‘chiq.
func startPprof(addr string) (bound string, stop func(), err error) {
	if addr == "" {
		return "", func() {}, nil
	}
	host, _, err := net.SplitHostPort(addr)
	if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() {
		return "", nil, errors.New("HUB_PPROF_ADDR faqat loopback IP:port bo‘lishi kerak (masalan 127.0.0.1:6061)")
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return "", nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /debug/pprof/profile", pprof.Profile)
	// WriteTimeout yo‘q: profil so‘ralgan soniya davomida yoziladi.
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
			log.Printf("pprof tinglovchisi to‘xtadi: %v", err)
		}
	}()
	return listener.Addr().String(), func() { _ = server.Close() }, nil
}
