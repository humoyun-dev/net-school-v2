package media

import (
	"bufio"
	"net"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

const jwt = "aaa.bbb.ccc"

// upstream LiveKit o‘rniga: kelgan so‘rov sarlavhasini yozib oladi, 101 beradi va qaytarib aks ettiradi.
func upstream(t *testing.T, reply string) (host string, seen chan string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	seen = make(chan string, 4)
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				r := bufio.NewReader(conn)
				var head strings.Builder
				for {
					line, err := r.ReadString('\n')
					if err != nil {
						return
					}
					head.WriteString(line)
					if line == "\r\n" {
						break
					}
				}
				seen <- head.String()
				conn.Write([]byte(reply))
				if strings.HasPrefix(reply, "HTTP/1.1 101") {
					buf := make([]byte, 64)
					for {
						n, err := r.Read(buf)
						if err != nil {
							return
						}
						conn.Write(append([]byte("echo:"), buf[:n]...))
					}
				}
			}()
		}
	}()
	return l.Addr().String(), seen
}

func signalServer(t *testing.T, host string) *httptest.Server {
	t.Helper()
	s := &Signal{host: host, handshake: 200 * time.Millisecond, open: map[net.Conn]struct{}{}}
	t.Cleanup(s.Close)
	mux := httpx.Mux(nil, "", []httpx.Route{{Method: "GET", Pattern: "/rtc/{rest...}", Public: true, Handle: s.handle}}, nil)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func handshake(t *testing.T, server *httptest.Server, target string, headers ...string) (status string, r *bufio.Reader, conn net.Conn) {
	t.Helper()
	conn, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	req := "GET " + target + " HTTP/1.1\r\nHost: hub\r\n" + strings.Join(headers, "\r\n") + "\r\n\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	r = bufio.NewReader(conn)
	status, _ = r.ReadString('\n')
	return strings.TrimSpace(status), r, conn
}

var upgrade = []string{"Connection: Upgrade", "Upgrade: websocket"}

func TestSignalTunnelsAndStripsCookie(t *testing.T) {
	host, seen := upstream(t, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
	server := signalServer(t, host)
	status, r, conn := handshake(t, server, "/rtc/v1?access_token="+jwt+"&x=1", append(upgrade, "Cookie: __Host-ns_sid=secret")...)
	if status != "HTTP/1.1 101 Switching Protocols" {
		t.Fatalf("holat: %q", status)
	}
	head := <-seen
	if strings.Contains(strings.ToLower(head), "cookie") || !strings.HasPrefix(head, "GET /rtc/v1?access_token="+jwt+"&x=1 HTTP/1.1\r\n") {
		t.Fatalf("upstream so‘rovi: %q", head)
	}
	for { // qolgan javob sarlavhalari
		if line, _ := r.ReadString('\n'); line == "\r\n" {
			break
		}
	}
	conn.Write([]byte("ping"))
	buf := make([]byte, 9)
	if _, err := r.Read(buf); err != nil || string(buf) != "echo:ping" {
		t.Fatalf("tunnel: %q %v", buf, err)
	}
	// Tunnel qo‘l siqish muddatidan (200 ms) uzoq yashaydi: muddat faqat 101 gacha amal qiladi.
	time.Sleep(600 * time.Millisecond)
	conn.Write([]byte("late"))
	buf = make([]byte, 9)
	if _, err := r.Read(buf); err != nil || string(buf) != "echo:late" {
		t.Fatalf("tunnel muddatdan keyin uzildi: %q %v", buf, err)
	}
}

func TestSignalRefusals(t *testing.T) {
	host, _ := upstream(t, "HTTP/1.1 401 Unauthorized\r\nContent-Length: 4\r\n\r\nnope")
	server := signalServer(t, host)
	for _, tc := range []struct {
		name, target string
		headers      []string
		want         string
	}{
		{"upgrade’siz GET Express 404", "/rtc/v1?access_token=" + jwt, nil, "HTTP/1.1 404 Not Found"},
		{"websocket emas", "/rtc/v1?access_token=" + jwt, []string{"Connection: Upgrade", "Upgrade: h2c"}, "HTTP/1.1 400 Bad Request"},
		{"token yo‘q", "/rtc/v1", upgrade, "HTTP/1.1 400 Bad Request"},
		{"bo‘sh token", "/rtc/v1?access_token=", upgrade, "HTTP/1.1 400 Bad Request"},
		{"ikki token", "/rtc/v1?access_token=a&access_token=b", upgrade, "HTTP/1.1 400 Bad Request"},
		{"sarlavha va so‘rov farq qiladi", "/rtc/v1?access_token=x.y.z", append(upgrade, "Authorization: Bearer "+jwt), "HTTP/1.1 400 Bad Request"},
		{"Bearer shakli yaroqsiz", "/rtc/v1", append(upgrade, "Authorization: Bearer abc"), "HTTP/1.1 400 Bad Request"},
		{"sarlavhadagi token yetadi, upstream 401", "/rtc/v1", append(upgrade, "Authorization: bearer "+jwt), "HTTP/1.1 401 Unauthorized"},
		{"so‘rovdagi va sarlavhadagi bir xil", "/rtc/v1?access_token=" + jwt, append(upgrade, "Authorization: Bearer "+jwt), "HTTP/1.1 401 Unauthorized"},
	} {
		if status, _, _ := handshake(t, server, tc.target, tc.headers...); status != tc.want {
			t.Errorf("%s: %q, kutilgan %q", tc.name, status, tc.want)
		}
	}
}

func TestSignalUpstreamDown(t *testing.T) {
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	dead := l.Addr().String()
	l.Close()
	server := signalServer(t, dead)
	if status, _, _ := handshake(t, server, "/rtc/v1?access_token="+jwt, upgrade...); status != "HTTP/1.1 502 Bad Gateway" {
		t.Fatalf("holat: %q", status)
	}
}
