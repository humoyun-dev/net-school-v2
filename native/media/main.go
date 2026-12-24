// Media jarayoni bitta namoyish uchun ota jarayondan kanal va qisqa muddatli token oladi.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/gorilla/websocket"
	"github.com/livekit/protocol/logger"
	lk "github.com/livekit/server-sdk-go/v2"
)

type noHTTP struct{}

func (noHTTP) RoundTrip(*http.Request) (*http.Response, error) { return nil, invalid }

func restrictSignalling(origin, address string) {
	u, _ := url.Parse(origin)
	port := u.Port()
	if port == "" {
		port = "443"
	}
	expected := net.JoinHostPort(u.Hostname(), port)
	// SDK ulanish xatosidan keyin HTTP diagnostika so‘rovi yuborishi mumkin.
	http.DefaultClient.Transport = noHTTP{}
	websocket.DefaultDialer = &websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
		NetDialContext:   func(context.Context, string, string) (net.Conn, error) { return nil, invalid },
		NetDialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if addr != expected {
				return nil, invalid
			}
			if address != "" {
				addr = net.JoinHostPort(address, port)
			}
			dialer := tls.Dialer{Config: &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12}}
			return dialer.DialContext(ctx, network, addr)
		},
	}
}

func pipe(f *os.File) bool {
	stat, err := f.Stat()
	return err == nil && stat.Mode()&os.ModeNamedPipe != 0
}

func run() error {
	if len(os.Args) != 1 || !pipe(os.Stdin) || !pipe(os.Stdout) {
		return invalid
	}
	data, err := readBlock(os.Stdin, maxHello)
	var h hello
	if err != nil || !decode(data, &h) || !h.valid(time.Now()) {
		return invalid
	}
	restrictSignalling(h.Origin, h.Address)
	return session(context.Background(), h, os.Stdin, os.Stdout)
}

const failure = "Media sessiyasi bajarilmadi."

func main() {
	diagnostics := os.Stderr
	// Pion loggerlari muhitdan tanlangan darajada ham stderr ga ICE tafsilotlarini yozmasin.
	sink, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		os.Exit(1)
	}
	os.Stderr = sink
	defer sink.Close()
	log.SetOutput(io.Discard)
	lk.SetLogger(logger.GetDiscardLogger())
	if err := run(); err != nil && !errors.Is(err, context.Canceled) && err != io.EOF {
		fmt.Fprintln(diagnostics, failure)
		if err == unsupportedCodec {
			os.Exit(3) // Ota jarayon buni boshqa uzilishlardan ajratadi (README).
		}
		os.Exit(1)
	}
}
