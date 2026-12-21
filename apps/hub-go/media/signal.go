package media

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// defaultHandshake media serverdan 101 shu vaqtda kelmasa uziladi (signal-proxy.ts HANDSHAKE_TIMEOUT_MS).
const defaultHandshake = 10 * time.Second

var bearer = regexp.MustCompile(`(?i)^Bearer ([a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)$`)

// Signal LiveKit signalizatsiyasi (WebSocket `/rtc`) hub TLS’i orqali: bitta origin va sertifikat. Faqat tokenli
// WebSocket upgrade uzatiladi, media serverning boshqa HTTP yo‘llariga (Twirp API) tunnel emas. Tokenni LiveKit tekshiradi;
// media (DTLS-SRTP) bu yo‘ldan o‘tmaydi. Nest `signal-proxy.ts` bilan bir xil qoidalar.
type Signal struct {
	host      string        // LiveKit host:port (ichki http)
	handshake time.Duration // 0 — defaultHandshake
	mu        sync.Mutex
	open      map[net.Conn]struct{}
}

// NewSignal LiveKit manziliga (ichki `http://host:port`, ParseConfig tekshirgan) uzatuvchi proksi.
func NewSignal(c Config) *Signal {
	u, _ := url.Parse(c.URL)
	host := u.Host
	if u.Port() == "" {
		host = net.JoinHostPort(u.Hostname(), "80")
	}
	return &Signal{host: host, open: map[net.Conn]struct{}{}}
}

// Close ochiq tunnellarni uzadi (Nest onModuleDestroy).
func (s *Signal) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for conn := range s.open {
		conn.Close()
	}
}

func (s *Signal) track(conn net.Conn) func() {
	s.mu.Lock()
	s.open[conn] = struct{}{}
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		delete(s.open, conn)
		s.mu.Unlock()
		conn.Close()
	}
}

// hasToken Nest `hasMediaToken`: token so‘rov satrida yoki `Authorization: Bearer` da; ikkalasi ham bo‘lsa bir xil bo‘lishi kerak.
func hasToken(r *http.Request) bool {
	query := httpx.ParseQuery(r.URL.RawQuery)["access_token"]
	headers := r.Header.Values("Authorization")
	if len(headers) == 0 {
		return len(query) == 1 && query[0] != ""
	}
	if len(headers) != 1 {
		return false
	}
	m := bearer.FindStringSubmatch(headers[0])
	return m != nil && (len(query) == 0 || len(query) == 1 && query[0] == m[1])
}

// hasConnectionToken `Connection` kabi vergul bilan ajratilgan sarlavhada token bormi.
func hasConnectionToken(values []string, token string) bool {
	for _, v := range values {
		for part := range strings.SplitSeq(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func (s *Signal) handle(c *httpx.Ctx) {
	r, w := c.R, c.W
	// Node 'upgrade' hodisasi faqat `Connection: upgrade` + `Upgrade` bilan keladi; qolgani Express’da oddiy 404.
	if r.Header.Get("Upgrade") == "" || !hasConnectionToken(r.Header.Values("Connection"), "upgrade") {
		httpx.Fail(w, r, "not_found", "", "")
		return
	}
	if r.Method != http.MethodGet || !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || !hasToken(r) ||
		strings.Contains(r.URL.Path, "..") {
		httpx.Refuse(w, http.StatusBadRequest)
		return
	}
	handshake := cmp.Or(s.handshake, defaultHandshake)
	ctx, cancel := context.WithTimeout(r.Context(), handshake)
	defer cancel()
	upstream, err := (&net.Dialer{}).DialContext(ctx, "tcp", s.host)
	if err != nil {
		httpx.Refuse(w, http.StatusBadGateway)
		return
	}
	defer upstream.Close()
	// Mijoz tez uzilsa kutish to‘xtaydi; panel cookie’si media serverga bormaydi.
	stop := context.AfterFunc(ctx, func() { upstream.Close() })
	defer stop()
	upstream.SetDeadline(time.Now().Add(handshake))
	header := r.Header.Clone()
	header.Del("Cookie")
	var request bytes.Buffer
	request.WriteString("GET " + r.URL.RequestURI() + " HTTP/1.1\r\nHost: " + r.Host + "\r\n")
	header.Write(&request)
	request.WriteString("\r\n")
	if _, err := upstream.Write(request.Bytes()); err != nil {
		httpx.Refuse(w, http.StatusBadGateway)
		return
	}
	reader := bufio.NewReader(upstream)
	head, status, err := readHead(reader)
	if err != nil {
		httpx.Refuse(w, http.StatusBadGateway)
		return
	}
	if status != http.StatusSwitchingProtocols {
		// 101 o‘rniga oddiy javob (yaroqsiz token): holat uzatiladi va ulanish yopiladi.
		httpx.Refuse(w, status)
		return
	}
	// Qo‘l siqish tugadi: muddat va mijoz konteksti endi tunnelni uzmasin (u soatlab yashaydi).
	stop()
	cancel()
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		httpx.Fail(w, r, "internal", "", "")
		return
	}
	client, rw, err := hijacker.Hijack()
	if err != nil {
		log.Printf("[%s] /rtc hijack: %v", c.CorrelationID, err)
		return
	}
	// Hijack’dan keyin HTTP serverning o‘qish/yozish muddatlari tunnelga tegmasin.
	client.SetDeadline(time.Time{})
	upstream.SetDeadline(time.Time{})
	defer s.track(client)()
	defer s.track(upstream)()
	if _, err := client.Write(head); err != nil {
		return
	}
	done := make(chan struct{}, 2)
	go func() { io.Copy(upstream, rw); done <- struct{}{} }()
	go func() { io.Copy(client, reader); done <- struct{}{} }()
	<-done // biri uzilsa ikkinchisi ham yopiladi (defer’lar)
}

// readHead javob sarlavhasini xom baytlari bilan o‘qiydi (101 da mijozga o‘zgarishsiz uzatiladi).
func readHead(r *bufio.Reader) (head []byte, status int, err error) {
	for {
		line, err := r.ReadBytes('\n')
		if err != nil || len(head)+len(line) > 64<<10 {
			return nil, 0, io.ErrUnexpectedEOF
		}
		head = append(head, line...)
		if len(bytes.TrimRight(line, "\r\n")) == 0 {
			break
		}
	}
	fields := strings.Fields(strings.SplitN(string(head), "\r\n", 2)[0])
	if len(fields) < 2 {
		return nil, 0, io.ErrUnexpectedEOF
	}
	status, err = strconv.Atoi(fields[1])
	if err != nil || status < 100 || status > 599 {
		return nil, 0, io.ErrUnexpectedEOF
	}
	return head, status, nil
}
