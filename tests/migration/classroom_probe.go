// A04 sinovi: HTTPS orqali kuzatilgan v1 javoblarini o'zgarishsiz taqqoslashga beradi.
package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"time"
)

type scenario struct {
	CorrelationID string
	Origin        string
	CA            string
	Requests      []struct{ Path, Cookie string }
}

type result struct {
	HTTP int             `json:"http"`
	Body json.RawMessage `json:"body"`
}

func run() error {
	var input scenario
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(input.CA)) {
		return fmt.Errorf("sinov CA sertifikati yaroqsiz")
	}
	client := &http.Client{
		Transport:     &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       10 * time.Second,
	}
	defer client.CloseIdleConnections()
	var results []result
	for _, item := range input.Requests {
		req, err := http.NewRequest("GET", input.Origin+item.Path, nil)
		if err != nil {
			return err
		}
		if req.URL.Scheme != "https" {
			return fmt.Errorf("sinov hubi HTTPS talab qiladi")
		}
		if item.Cookie != "" {
			req.Header.Set("Cookie", item.Cookie)
		}
		req.Header.Set("x-correlation-id", input.CorrelationID)
		res, err := client.Do(req)
		if err != nil {
			return err
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			return err
		}
		media, _, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
		if err != nil || media != "application/json" || res.Header.Get("x-correlation-id") != input.CorrelationID {
			return fmt.Errorf("v1 javob sarlavhalari mos kelmadi: %s", item.Path)
		}
		results = append(results, result{HTTP: res.StatusCode, Body: body})
	}
	return json.NewEncoder(os.Stdout).Encode(results)
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
