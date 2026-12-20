// A04 sinovi: HTTPS orqali kuzatilgan v1 javoblarini o'zgarishsiz taqqoslashga beradi.
package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"
)

type scenario struct {
	CorrelationID string
	Origin        string
	CA            string
	Requests      []struct {
		Path, Cookie string
		Lifecycle    *lessonMutation
	}
}

type lessonMutation struct {
	Action          string
	RequestID       string
	Title           *string
	DurationMinutes *int
}

func requestFor(origin, path string, mutation *lessonMutation) (*http.Request, error) {
	if mutation == nil {
		return http.NewRequest(http.MethodGet, origin+path, nil)
	}
	parts := strings.Split(path, "/")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "api" || parts[2] != "v1" || parts[4] == "" {
		return nil, fmt.Errorf("dars manzili yaroqsiz")
	}
	body := make(map[string]any)
	switch {
	case mutation.Action == "start" && parts[3] == "rooms" && parts[5] == "lessons":
		if mutation.Title != nil {
			body["title"] = *mutation.Title
		}
		if mutation.DurationMinutes != nil {
			body["durationMinutes"] = *mutation.DurationMinutes
		}
	case mutation.Action == "end" && parts[3] == "lessons" && parts[5] == "end":
		// Oddiy yakunlashda qayta yuklash so'ralmaydi.
	default:
		return nil, fmt.Errorf("dars amali va manzili mos emas")
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPost, origin+path, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", mutation.RequestID)
	return req, nil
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
		req, err := requestFor(input.Origin, item.Path, item.Lifecycle)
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
