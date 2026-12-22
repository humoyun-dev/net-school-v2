// Package routeusage eski API yo‘llarini o‘chirish darvozasi uchun so‘rovlarni sanab, davriy jurnalga yozadi.
// Qator shartnomasi: scripts/migration/route_usage.py (H04). So‘rov bo‘lmasa ham xulosa qatori yoziladi, aks holda
// jim davr «0 chaqiruv» dan farq qilmaydi. Hubning boshqa jurnal qatorlarida `route_usage` so‘zi bo‘lmasin.
package routeusage

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/web"
)

// Interval shartnomadagi flush oralig‘i (skript 6 daqiqadan katta uzilishni rad etadi).
const Interval = 5 * time.Minute

// maxKeys bitta oraliqdagi turli yozuvlar chegarasi: mijoz satri (User-Agent) so‘rov yuboruvchidan keladi.
const maxKeys = 1000

const stamp = "2006-01-02T15:04:05Z"

type key struct {
	method, pattern string
	fallback        bool
	client          string
}

// Log bitta jarayonning sanog‘i.
type Log struct {
	hub    string
	since  time.Time
	mu     sync.Mutex
	counts map[key]int
}

// New hub bo‘shliqsiz va qayta ishga tushganda o‘zgarmaydigan nom (HUB_NAME).
func New(hub string) *Log {
	return &Log{hub: hub, since: time.Now().UTC(), counts: map[key]int{}}
}

// Wrap har so‘rovni kelgan zahoti, ishlovchi yoki NestJS’ga uzatishdan oldin sanaydi: ochiq turgan long-poll va
// WebSocket ham oynada ko‘rinadi.
func (l *Log) Wrap(next http.Handler, classify func(*http.Request) (pattern string, fallback bool)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pattern, fallback := classify(r)
		l.record(r.Method, pattern, fallback, r.UserAgent())
		next.ServeHTTP(w, r)
	})
}

func (l *Log) record(method, pattern string, fallback bool, userAgent string) {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete,
		http.MethodOptions, http.MethodConnect, http.MethodTrace:
	default:
		method = "OTHER"
	}
	k := key{method, pattern, fallback, client(userAgent)}
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.counts[k]; !ok && len(l.counts) >= maxKeys {
		k.client = "" // chegaradan oshgani «aniqlanmagan mijoz» bo‘lib sanaladi
	}
	l.counts[k]++
}

// client User-Agent’ning birinchi tokeni (≤ 32 bayt). Faqat shu belgilar qoladi: `_` va `:` yo‘q, shuning uchun mijoz
// jurnalga `route_usage` yoki `nestproxy:` yozdira olmaydi.
func client(userAgent string) string {
	first, _, _ := strings.Cut(userAgent, " ")
	b := []byte(first[:min(len(first), 32)])
	for i, c := range b {
		if !('a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9' || strings.IndexByte("./+-", c) >= 0) {
			b[i] = '-'
		}
	}
	return string(b)
}

// Start bo‘sh boshlang‘ich xulosani (at = since) yozadi va har interval’da flush qiladi. stop server so‘rovlarni
// tugatgach chaqiriladi: qoldiqni final=true bilan yozadi.
func (l *Log) Start(interval time.Duration) (stop func()) {
	l.flush(l.since, false)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case at := <-ticker.C:
				l.flush(at, false)
			}
		}
	}()
	return func() {
		cancel()
		<-done
		l.flush(time.Now(), true)
	}
}

// flush hamma yozuv va ulardan keyin xulosa qatori; `at` bitta.
func (l *Log) flush(at time.Time, final bool) {
	l.mu.Lock()
	counts := l.counts
	l.counts = map[key]int{}
	l.mu.Unlock()
	since, now := l.since.Format(stamp), at.UTC().Format(stamp)
	records := make([]string, 0, len(counts))
	for k, n := range counts {
		records = append(records, fmt.Sprintf("method=%s pattern=%q fallback=%t client=%q count=%d", k.method, k.pattern, k.fallback, k.client, n))
	}
	slices.Sort(records)
	for _, record := range records {
		log.Printf("route_usage hub=%s since=%s at=%s %s", l.hub, since, now, record)
	}
	end := ""
	if final {
		end = " final=true"
	}
	log.Printf("route_usage hub=%s since=%s at=%s records=%d%s", l.hub, since, now, len(counts), end)
}

// Classifier so‘rovni (yo‘l naqshi, fallback) ga aylantiradi. served — Go o‘zi javob beradigan yo‘llar; known — barcha
// ma’lum v1 yo‘llar (gibrid rejimda uzatiladiganlari ham naqshi bilan ko‘rinsin); panel — Go veb-panelni beradi.
func Classifier(served, known []httpx.Route, panel bool) func(*http.Request) (string, bool) {
	isServed, isKnown := httpx.Patterns(served), httpx.Patterns(known)
	return func(r *http.Request) (string, bool) {
		if panel && web.Serves(r) {
			if strings.HasPrefix(r.URL.EscapedPath(), "/assets/") {
				return "/assets/*", false
			}
			return "/*", false
		}
		if p := isServed(r); p != "" {
			return p, false
		}
		if p := isKnown(r); p != "" {
			return p, true
		}
		// Noma’lum yo‘l chegaralangan guruhga: xom yo‘l (ID, hash) va so‘rov satri yozilmaydi.
		switch p := r.URL.EscapedPath(); {
		case strings.HasPrefix(p, "/api/v1/"):
			return "/api/v1/*", true
		case strings.HasPrefix(p, "/rtc/"):
			return "/rtc/*", true
		}
		return "/*", true
	}
}
