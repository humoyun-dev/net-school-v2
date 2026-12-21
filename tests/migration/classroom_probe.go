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
	"regexp"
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
		Help         string
	}
}

type lessonMutation struct {
	Action          string
	RequestID       string
	Title           *string
	DurationMinutes *int
}

var clearHelpPath = regexp.MustCompile("^/api/v1/help-requests/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

func requestFor(origin, path string, mutation *lessonMutation, help string) (*http.Request, error) {
	if help != "" {
		if help != "clear" || mutation != nil || !clearHelpPath.MatchString(path) {
			return nil, fmt.Errorf("yordam so‘rovi manzili yoki amali yaroqsiz")
		}
		req, err := http.NewRequest(http.MethodDelete, origin+path, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Origin", origin)
		return req, nil
	}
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
		req, err := requestFor(input.Origin, item.Path, item.Lifecycle, item.Help)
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
		if res.Header.Get("x-correlation-id") != input.CorrelationID {
			return fmt.Errorf("v1 javob sarlavhalari mos kelmadi: %s", item.Path)
		}
		if item.Help == "clear" && res.StatusCode == http.StatusNoContent {
			if len(body) != 0 {
				return fmt.Errorf("204 javobi bo‘sh bo‘lishi kerak")
			}
			results = append(results, result{HTTP: res.StatusCode})
			continue
		}
		media, _, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
		if err != nil || media != "application/json" {
			return fmt.Errorf("v1 javobi JSON bo‘lishi kerak: %s", item.Path)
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
