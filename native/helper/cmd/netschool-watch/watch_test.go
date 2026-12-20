package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
)

const (
	deviceID   = "0fb18a60-dfe9-4499-b865-102802cdf719"
	lessonID   = "9b384612-914f-4e3d-8429-dffd04b38a7b"
	showID     = "232339df-6865-4f05-84e1-68946e7f156d"
	statusPath = "/api/v1/device/show/status"
	grantPath  = "/api/v1/device/show?showId=" + showID
	testGrant  = "test.watch.grant"
)

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// Har sinov alohida CA, TLS server kaliti va Companion identifikator kalitini yaratadi.
func certs() (tls.Certificate, []byte) {
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der := must(x509.CreateCertificate(rand.Reader, ca, ca, pub, key))
	pub2, key2, _ := ed25519.GenerateKey(rand.Reader)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), NotBefore: ca.NotBefore, NotAfter: ca.NotAfter, IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	leafDER := must(x509.CreateCertificate(rand.Reader, leaf, ca, pub2, key))
	return tls.Certificate{Certificate: [][]byte{leafDER}, PrivateKey: key2}, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

type fixture struct {
	dir     string
	origin  string
	profile profile
	count   atomic.Int64
}

type respond func(int, http.ResponseWriter, *http.Request)

func newFixture(t *testing.T, reply respond) *fixture {
	t.Helper()
	keyPEM, key, err := hub.GenerateKeyPEM()
	if err != nil {
		t.Fatal(err)
	}
	pub := key.Public().(ed25519.PublicKey)
	f := &fixture{dir: t.TempDir()}
	var previous atomic.Int64
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := int(f.count.Add(1))
		path := statusPath
		if n == 2 {
			path = grantPath
		}
		ts := r.Header.Get("x-ns-timestamp")
		stamp, e := strconv.ParseInt(ts, 10, 64)
		sig, e2 := base64.RawURLEncoding.DecodeString(r.Header.Get("x-ns-signature"))
		input := fmt.Sprintf("NSDEV1\nGET\n%s\n%s\n%x", r.RequestURI, ts, sha256.Sum256(nil))
		body, e3 := io.ReadAll(r.Body)
		if e != nil || e2 != nil || e3 != nil || len(body) != 0 || stamp <= previous.Swap(stamp) ||
			r.RequestURI != path || r.Method != http.MethodGet || r.Header.Get("x-ns-device-id") != deviceID ||
			r.Header.Get("x-ns-signer") != "companion" || !ed25519.Verify(pub, []byte(input), sig) {
			t.Errorf("so'rov %d uchun yo'l, usul yoki imzo mos kelmadi", n)
			w.WriteHeader(403)
			return
		}
		reply(n, w, r)
	}))
	cert, ca := certs()
	server.TLS = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	server.Config.ErrorLog = log.New(io.Discard, "", 0)
	server.StartTLS()
	t.Cleanup(server.Close)
	f.origin = server.URL
	f.profile = profile{Origin: f.origin, DeviceID: deviceID, SiteID: lessonID, PublicKey: must(hub.EncodePublicKey(pub)), EnrolledAt: time.Now().UTC().Format(time.RFC3339Nano)}
	f.write(t, "device.json", must(json.Marshal(f.profile)))
	f.write(t, "device.key", keyPEM)
	f.write(t, "hub-ca.pem", ca)
	return f
}

func (f *fixture) write(t *testing.T, name string, raw []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.dir, name), raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func validReply(n int, w http.ResponseWriter, r *http.Request) {
	if n == 2 {
		_ = json.NewEncoder(w).Encode(hub.WatchGrant{URL: "wss://" + r.Host, Role: "watch", Token: testGrant})
		return
	}
	_ = json.NewEncoder(w).Encode(hub.WatchStatus{LessonID: lessonID, ShowID: showID})
}

func runFixture(t *testing.T, f *fixture, limit time.Duration) []byte {
	t.Helper()
	root := must(os.OpenRoot(f.dir))
	defer root.Close()
	var buf bytes.Buffer
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if err := watch(ctx, root, &buf, 10*time.Millisecond, limit); err == nil || ctx.Err() != nil {
		t.Fatal("broker o'z vaqtida to'xtamadi")
	}
	return buf.Bytes()
}

func readFrame(t *testing.T, r io.Reader) []byte {
	t.Helper()
	var size uint32
	if err := binary.Read(r, binary.BigEndian, &size); err != nil || size == 0 || size > maxHello {
		t.Fatal("kadr uzunligi xato", err)
	}
	b := make([]byte, size)
	if _, err := io.ReadFull(r, b); err != nil {
		t.Fatal("kadr uzildi")
	}
	return b
}

func checkHello(t *testing.T, r io.Reader, origin string) {
	t.Helper()
	raw := readFrame(t, r)
	var v hello
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&v) != nil || d.Decode(new(any)) != io.EOF || v != (hello{Origin: origin, URL: "wss" + strings.TrimPrefix(origin, "https"), Room: showID, Role: "watch", Token: testGrant, FPS: 15}) {
		t.Fatal("hello shartnomaga mos kelmadi")
	}
}

func TestRefusedResponses(t *testing.T) {
	for _, tc := range []struct {
		name       string
		step, code int
		body       string
	}{
		{"locked", 1, 409, ""}, {"bad-signature", 1, 401, ""}, {"server-error", 4, 503, ""},
		{"invalid-json", 1, 200, "{}{}"}, {"missing-lesson", 1, 200, `{"showId":"` + showID + `"}`},
		{"uppercase-show", 1, 200, `{"lessonId":"` + lessonID + `","showId":"` + strings.ToUpper(showID) + `"}`},
		{"query-in-show", 1, 200, `{"lessonId":"` + lessonID + `","showId":"` + showID + `&x=y"}`},
		{"scope-race", 2, 409, ""}, {"redirect", 2, 307, ""}, {"wrong-role", 2, 200, `{"url":"wss://HOST","role":"publish","token":"x"}`},
		{"other-origin", 2, 200, `{"url":"wss://elsewhere.test","role":"watch","token":"x"}`},
		{"credentials-in-url", 2, 200, `{"url":"wss://HOST?token=x","role":"watch","token":"x"}`},
		{"cleartext", 2, 200, `{"url":"ws://HOST","role":"watch","token":"x"}`},
		{"control-in-token", 2, 200, `{"url":"wss://HOST","role":"watch","token":"a\u0000b"}`},
		{"empty-token", 2, 200, `{"url":"wss://HOST","role":"watch","token":""}`},
		{"large-hello", 2, 200, `{"url":"wss://HOST","role":"watch","token":"` + strings.Repeat("x", maxHello) + `"}`},
		{"changed-before-hello", 3, 200, `{"lessonId":"` + lessonID + `","showId":"` + deviceID + `"}`},
		{"locked-before-hello", 3, 409, ""},
		{"new-lesson-before-hello", 3, 200, `{"lessonId":"` + deviceID + `","showId":"` + showID + `"}`},
		{"changed-after-hello", 4, 200, `{"lessonId":"` + lessonID + `","showId":"` + deviceID + `"}`},
		{"new-lesson-after-hello", 4, 200, `{"lessonId":"` + deviceID + `","showId":"` + showID + `"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t, func(n int, w http.ResponseWriter, r *http.Request) {
				if n > tc.step {
					t.Error("rad etilgandan keyin yana so'rov keldi")
					w.WriteHeader(403)
					return
				}
				if n != tc.step {
					validReply(n, w, r)
					return
				}
				if tc.code == 307 {
					w.Header().Set("Location", "/redirect-forbidden")
				}
				w.WriteHeader(tc.code)
				_, _ = io.WriteString(w, strings.ReplaceAll(tc.body, "HOST", r.Host))
			})
			output := bytes.NewReader(runFixture(t, f, time.Second))
			if tc.step > 3 {
				checkHello(t, output, f.origin)
			}
			if output.Len() != 0 || f.count.Load() != int64(tc.step) {
				t.Fatal("rad javobidan keyin ortiqcha so'rov yoki kadr")
			}
		})
	}
}

func TestTimeout(t *testing.T) {
	f := newFixture(t, func(n int, w http.ResponseWriter, r *http.Request) {
		if n < 4 {
			validReply(n, w, r)
			return
		}
		<-r.Context().Done()
	})
	output := bytes.NewReader(runFixture(t, f, 250*time.Millisecond))
	checkHello(t, output, f.origin)
	if output.Len() != 0 || f.count.Load() != 4 {
		t.Fatal("kechikkan tasdiq qabul qilindi")
	}
}

func TestInvalidProfiles(t *testing.T) {
	for _, name := range []string{"mismatch", "missing-key", "malformed-key", "invalid-device", "invalid-site", "invalid-date", "unsafe-origin", "trailing-fragment", "unknown-ca", "wrong-host", "empty-ca", "malformed-ca", "oversize", "key-link", "dangling-ca"} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t, func(n int, w http.ResponseWriter, r *http.Request) {
				t.Error("profil rad etilishi kerak edi")
				w.WriteHeader(403)
			})
			p := f.profile
			switch name {
			case "mismatch":
				p.PublicKey = "invalid"
			case "missing-key":
				if err := os.Rename(filepath.Join(f.dir, "device.key"), filepath.Join(f.dir, "helper.key")); err != nil {
					t.Fatal(err)
				}
			case "malformed-key":
				f.write(t, "device.key", []byte("invalid"))
			case "invalid-device":
				p.DeviceID = "invalid"
			case "invalid-site":
				p.SiteID = "invalid"
			case "invalid-date":
				p.EnrolledAt = "invalid"
			case "unsafe-origin":
				p.Origin = strings.Replace(p.Origin, "https://", "https://u@", 1)
			case "trailing-fragment":
				p.Origin += "#"
			case "unknown-ca":
				if err := os.Remove(filepath.Join(f.dir, "hub-ca.pem")); err != nil {
					t.Fatal(err)
				}
			case "wrong-host":
				p.Origin = strings.Replace(p.Origin, "127.0.0.1", "localhost", 1)
			case "empty-ca":
				f.write(t, "hub-ca.pem", nil)
			case "malformed-ca":
				f.write(t, "hub-ca.pem", append([]byte("invalid\n"), must(os.ReadFile(filepath.Join(f.dir, "hub-ca.pem")))...))
			case "oversize":
				f.write(t, "device.key", make([]byte, maxProfileFile+1))
			case "key-link", "dangling-ca":
				base := "device.key"
				if name == "dangling-ca" {
					base = "hub-ca.pem"
				}
				path := filepath.Join(f.dir, base)
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("absent", path); err != nil {
					t.Skip("sinovga symlink yaratish huquqi kerak")
				}
			}
			f.write(t, "device.json", must(json.Marshal(p)))
			if len(runFixture(t, f, time.Second)) != 0 || f.count.Load() != 0 {
				t.Fatal("xato profil qabul qilindi")
			}
		})
	}
}

func testChild(t *testing.T, f *fixture) *exec.Cmd {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestNestWatchBroker$")
	cmd.Env = append(os.Environ(), "B02_TEST_WATCH_PROFILE="+f.dir)
	return cmd
}

func checkExit(t *testing.T, cmd *exec.Cmd, code int, stderr *bytes.Buffer) {
	t.Helper()
	err := cmd.Wait()
	var e *exec.ExitError
	if !(err == nil && code == 0 || errors.As(err, &e) && e.ExitCode() == code) || stderr.Len() != 0 {
		t.Fatalf("chiqish kodi yoki stderr kutilmaganday: %v (%d bayt)", err, stderr.Len())
	}
}

func TestParentCancellation(t *testing.T) {
	for _, tc := range []struct {
		name string
		send bool
		code int
	}{{"EOF", false, 0}, {"unexpected-byte", true, 1}} {
		t.Run(tc.name, func(t *testing.T) {
			entered := make(chan struct{})
			f := newFixture(t, func(_ int, _ http.ResponseWriter, r *http.Request) { close(entered); <-r.Context().Done() })
			cmd := testChild(t, f)
			stdin := must(cmd.StdinPipe())
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer stdin.Close()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("so'rov kelmadi")
			}
			if tc.send {
				_, _ = stdin.Write([]byte("x"))
			} else {
				stdin.Close()
			}
			checkExit(t, cmd, tc.code, &stderr)
			if stdout.Len() != 0 {
				t.Fatal("bekor qilinganda ma'lumot chiqdi")
			}
		})
	}
}

func TestPipesRequired(t *testing.T) {
	file := must(os.CreateTemp(t.TempDir(), "regular"))
	defer file.Close()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	noProfile := func() (*os.Root, error) { t.Error("profil ochildi"); return nil, errProfile }
	if runPiped(file, w, noProfile) != 2 || runPiped(r, file, noProfile) != 2 {
		t.Fatal("oddiy fayl qabul qilindi")
	}
}

func TestOutputTimeout(t *testing.T) {
	r, w := io.Pipe()
	defer r.Close()
	defer w.Close()
	if err := writeFrame(t.Context(), w, []byte("active"), 20*time.Millisecond); err == nil {
		t.Fatal("to'lgan quvur qabul qilindi")
	}
}

func TestRepeatedActive(t *testing.T) {
	f := newFixture(t, func(n int, w http.ResponseWriter, r *http.Request) {
		if n == 7 {
			w.WriteHeader(http.StatusConflict)
			return
		}
		validReply(n, w, r)
	})
	r := bytes.NewReader(runFixture(t, f, time.Second))
	checkHello(t, r, f.origin)
	for range 3 {
		if !bytes.Equal(readFrame(t, r), []byte("active")) {
			t.Fatal("kadr active emas")
		}
	}
	if r.Len() != 0 || f.count.Load() != 7 {
		t.Fatal("ortiqcha kadr yoki so'rov")
	}
}

func TestUnambiguousProfile(t *testing.T) {
	p := profile{Origin: "https://localhost", DeviceID: deviceID, SiteID: lessonID, PublicKey: "synthetic", EnrolledAt: "2026-01-01T00:00:00Z"}
	raw := string(must(json.Marshal(p)))
	for _, s := range []string{
		strings.Replace(raw, "hubOrigin", "HUBORIGIN", 1),
		strings.Replace(raw, "{", `{"hubOrigin":"https://other.test",`, 1),
		raw + " {}",
	} {
		if _, err := decodeProfile([]byte(s)); err == nil {
			t.Fatal("bir qiymatli bo'lmagan profil qabul qilindi")
		}
	}
}
