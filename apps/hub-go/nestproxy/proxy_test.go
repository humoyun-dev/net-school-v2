package nestproxy

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

// start upstream (TLS) va undan oldingi proksi serverini ko‘taradi. Proksi serveri ishlab chiqarishdagi kabi qisqa taymautli.
func start(t *testing.T, upstream http.Handler) (front *httptest.Server, up *httptest.Server, caFile string) {
	t.Helper()
	up = httptest.NewTLSServer(upstream)
	t.Cleanup(up.Close)
	caFile = writeCA(t, up.Certificate())
	return serve(t, up.URL, caFile), up, caFile
}

func writeCA(t *testing.T, cert *x509.Certificate) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})
	if err := os.WriteFile(file, pemBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	return file
}

func serve(t *testing.T, upstream, caFile string) *httptest.Server {
	t.Helper()
	target, err := url.Parse(upstream)
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := New(target, caFile)
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewUnstartedServer(proxy)
	front.Config.ReadTimeout = 300 * time.Millisecond
	front.Config.WriteTimeout = 300 * time.Millisecond
	front.StartTLS()
	t.Cleanup(front.Close)
	return front
}

func TestForwardsRequestUntouched(t *testing.T) {
	var got struct {
		method, uri, host, xff, proto, corr, cookie, body string
		upgrade                                           bool
	}
	front, _, _ := start(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got.method, got.uri, got.host, got.body = r.Method, r.RequestURI, r.Host, string(b)
		got.xff, got.proto, got.corr, got.cookie = r.Header.Get("X-Forwarded-For"), r.Header.Get("X-Forwarded-Proto"), r.Header.Get(httpx.CorrelationHeader), r.Header.Get("Cookie")
		w.Header().Add("Set-Cookie", "a=1; Path=/")
		w.Header().Add("Set-Cookie", "b=2; Path=/")
		w.Header().Set("ETag", `W/"x"`)
		w.WriteHeader(201)
		w.Write([]byte("<&>"))
	}))
	req, _ := http.NewRequest("POST", front.URL+"/api/v1//x/?a=1&b=%20", strings.NewReader(`{"k":1}`))
	req.Header.Set("Cookie", "ns=1")
	req.Header.Set("X-Forwarded-For", "6.6.6.6") // mijoz soxtalashtirishi mumkin: Nest’ga faqat soket manzili boradi
	req.Header.Set(httpx.CorrelationHeader, "client-corr-1")
	res, err := front.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != 201 || string(body) != "<&>" || res.Header.Get("ETag") != `W/"x"` || len(res.Header.Values("Set-Cookie")) != 2 {
		t.Fatalf("javob o‘zgargan: %d %q %v", res.StatusCode, body, res.Header)
	}
	if got.method != "POST" || got.uri != "/api/v1//x/?a=1&b=%20" || got.body != `{"k":1}` || got.cookie != "ns=1" {
		t.Fatalf("so‘rov o‘zgargan: %+v", got)
	}
	if got.xff != "127.0.0.1" || got.proto != "https" || got.corr != "client-corr-1" {
		t.Fatalf("X-Forwarded-For soket manzili bo‘lishi kerak, mijoz qiymati emas: %+v", got)
	}
	if got.host != strings.TrimPrefix(front.URL, "https://") {
		t.Fatalf("Host mijozniki bo‘lishi kerak: %q", got.host)
	}
}

func TestCorrelationIDIsMintedOnceForInvalidHeader(t *testing.T) {
	var got string
	front, _, _ := start(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Get(httpx.CorrelationHeader)
	}))
	res, err := front.Client().Get(front.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if len(got) != 36 {
		t.Fatalf("Nest’ga yangi UUID borishi kerak: %q", got)
	}
}

func TestLongResponsesOutliveServerTimeouts(t *testing.T) {
	// Proksi serverida 300 ms taymaut: long-poll va yuklashlar shundan oshadi.
	front, _, _ := start(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		time.Sleep(700 * time.Millisecond)
		w.Write([]byte("kech"))
	}))
	slow := io.MultiReader(strings.NewReader("a"), delayed{700 * time.Millisecond}, strings.NewReader("b"))
	res, err := front.Client().Post(front.URL+"/api/v1/events", "application/octet-stream", slow)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if body, _ := io.ReadAll(res.Body); string(body) != "kech" || res.StatusCode != 200 {
		t.Fatalf("%d %q", res.StatusCode, body)
	}
}

type delayed struct{ d time.Duration }

func (r delayed) Read([]byte) (int, error) { time.Sleep(r.d); return 0, io.EOF }

func TestUpstreamDownGivesEnvelope(t *testing.T) {
	front, up, _ := start(t, http.NotFoundHandler())
	up.Close()
	for _, corr := range []string{"down-corr-001", ""} {
		req, _ := http.NewRequest("GET", front.URL+"/api/v1/sites", nil)
		if corr != "" {
			req.Header.Set(httpx.CorrelationHeader, corr)
		}
		res, err := front.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var env struct {
			Error struct{ Code, Message, CorrelationID string }
		}
		json.NewDecoder(res.Body).Decode(&env)
		res.Body.Close()
		if res.StatusCode != 503 || env.Error.Code != "upstream_unavailable" || env.Error.Message != "Upstream service unavailable" {
			t.Fatalf("%d %+v", res.StatusCode, env)
		}
		header := res.Header.Get(httpx.CorrelationHeader)
		if header == "" || env.Error.CorrelationID != header || (corr != "" && header != corr) {
			t.Fatalf("correlation: %q / %q", header, env.Error.CorrelationID)
		}
	}
}

func TestUntrustedUpstreamCertificateIsRefused(t *testing.T) {
	up := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("sir")) }))
	defer up.Close()
	// httptest serverlari bitta sertifikatni bo‘lishadi, shuning uchun boshqa CA alohida yaratiladi.
	front := serve(t, up.URL, writeCA(t, selfSigned(t)))
	res, err := front.Client().Get(front.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if body, _ := io.ReadAll(res.Body); res.StatusCode != 503 || strings.Contains(string(body), "sir") {
		t.Fatalf("CA ga ishonilmagan upstream o‘tkazilmasligi kerak: %d %q", res.StatusCode, body)
	}
}

func TestNewRejectsInsecureSetups(t *testing.T) {
	good := writeCA(t, httptest.NewTLSServer(http.NotFoundHandler()).Certificate())
	empty := filepath.Join(t.TempDir(), "empty.pem")
	os.WriteFile(empty, []byte("not a cert"), 0o600)
	https, _ := url.Parse("https://127.0.0.1:8446")
	plain, _ := url.Parse("http://127.0.0.1:8446")
	for name, tc := range map[string]struct {
		target *url.URL
		ca     string
	}{
		"plain http": {plain, good}, "no CA": {https, ""}, "missing CA file": {https, "/nonexistent/ca.pem"},
		"CA without certificates": {https, empty}, "nil upstream": {nil, good},
	} {
		if _, err := New(tc.target, tc.ca); err == nil {
			t.Errorf("%s: xato kutilgan edi", name)
		}
	}
}

func TestWebSocketUpgradeIsProxiedBothWays(t *testing.T) {
	var origin, xff string
	front, up, _ := start(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin, xff = r.Header.Get("Origin"), r.Header.Get("X-Forwarded-For")
		conn, err := (&websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		for {
			kind, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			conn.WriteMessage(kind, append([]byte("echo:"), msg...))
		}
	}))
	_ = up
	dialer := websocket.Dialer{TLSClientConfig: &tls.Config{RootCAs: rootsOf(front)}}
	conn, res, err := dialer.Dial("wss"+strings.TrimPrefix(front.URL, "https")+"/api/v1/device/thumbnails", http.Header{"Origin": {"https://hub.example"}})
	if err != nil {
		t.Fatalf("upgrade: %v (%v)", err, res)
	}
	defer conn.Close()
	// 300 ms server taymautidan uzoqroq turib ham ishlashi kerak.
	time.Sleep(600 * time.Millisecond)
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("kadr")); err != nil {
		t.Fatal(err)
	}
	kind, msg, err := conn.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || string(msg) != "echo:kadr" {
		t.Fatalf("%v %q %v", kind, msg, err)
	}
	if origin != "https://hub.example" || xff != "127.0.0.1" {
		t.Fatalf("Origin %q, X-Forwarded-For %q", origin, xff)
	}
}

func selfSigned(t *testing.T) *x509.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "boshqa-ca"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return cert
}

func rootsOf(s *httptest.Server) *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AddCert(s.Certificate())
	return pool
}
