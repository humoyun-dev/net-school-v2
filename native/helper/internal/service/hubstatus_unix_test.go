//go:build linux || darwin

package service

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/hubstatus"
)

func reportTemp(t *testing.T) string {
	t.Helper()
	fi, err := os.Stat(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() != 0 || fi.Mode().Perm()&0o022 != 0 {
		t.Skip("root va himoyalangan TMPDIR kerak")
	}
	return t.TempDir()
}

func TestUnixHubReportUsesActualSignedResult(t *testing.T) {
	dir := reportTemp(t)
	_, key, err := hub.GenerateKeyPEM()
	if err != nil {
		t.Fatal(err)
	}
	var calls, code atomic.Int32
	code.Store(http.StatusNoContent)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		body, err := io.ReadAll(r.Body)
		sig, sigErr := base64.RawURLEncoding.DecodeString(r.Header.Get("x-ns-signature"))
		input := fmt.Sprintf("NSDEV1\nPUT\n/api/v1/device/helper/status\n%s\n%x", r.Header.Get("x-ns-timestamp"), sha256.Sum256(body))
		if err != nil || sigErr != nil || r.Method != "PUT" || r.RequestURI != "/api/v1/device/helper/status" ||
			r.Header.Get("x-ns-signer") != "helper" || !ed25519.Verify(key.Public().(ed25519.PublicKey), []byte(input), sig) {
			t.Error("kutilgan imzolangan status so'rovi kelmadi")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(int(code.Load()))
	}))
	defer srv.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	client, err := hub.NewClient(srv.URL, ca, hub.NewSigner("fixture", key, "helper", time.Now))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	configured := false
	world := newUnixWorld(t, func(e *unixEnv) {
		e.Paths.DataRoot = dir
		e.LoadHub = func() (Hub, error) {
			if !configured {
				return nil, errors.New("sinov konfiguratsiyasi tayyor emas")
			}
			return client, nil
		}
	})
	check := func(advance time.Duration, want hubstatus.State, requests int32) {
		t.Helper()
		world.clock.t += advance
		world.svc.report(context.Background(), world.clock.t)
		got, err := hubstatus.Read(dir, time.Now)
		if err != nil || got != want || calls.Load() != requests {
			t.Fatalf("natija %q, xato %v, so'rov %d; kutilgan %q, %d", got, err, calls.Load(), want, requests)
		}
	}
	check(0, hubstatus.ConfigUnavailable, 0)
	configured = true
	check(HubLoadRetry, hubstatus.Online, 1)
	check(StatusInterval-time.Second, hubstatus.Online, 1)
	code.Store(http.StatusServiceUnavailable)
	check(time.Second, hubstatus.ReportFailed, 2)
	check(HubPollInterval-time.Second, hubstatus.ReportFailed, 2)
	code.Store(http.StatusOK)
	check(time.Second, hubstatus.ReportFailed, 3)
	code.Store(http.StatusNoContent)
	check(HubPollInterval, hubstatus.Online, 4)
}

func TestUnixHubReportClearedAtBothEndsOfLoop(t *testing.T) {
	dir := reportTemp(t)
	if err := hubstatus.Publish(dir, hubstatus.Online); err != nil {
		t.Fatal(err)
	}
	world := newUnixWorld(t, func(e *unixEnv) { e.Paths.DataRoot = dir })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	world.hub.reportFn = func() error {
		if _, err := hubstatus.Read(dir, time.Now); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("eski hisobot qolgan: %v", err)
		}
		cancel()
		return nil
	}
	runLoop(ctx, world.svc, dir)
	if len(world.hub.reports) != 1 {
		t.Fatal("mavjud status so'rovi bajarilmadi")
	}
	if _, err := hubstatus.Read(dir, time.Now); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("to'xtagandan keyin: %v", err)
	}
}

func TestUnixHubReportIgnoresPublicFileFailure(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "missing")
	upstream := &fakeHub{}
	h := unixReportHub{Hub: upstream, dataRoot: dir}
	ctx := context.Background()
	if err := h.ReportStatus(ctx, hub.Status{}); err != nil || len(upstream.reports) != 1 {
		t.Fatal("hisobot yo'qoldi", err)
	}
	want := errors.New("sinov xatosi")
	upstream.reportFn = func() error { return want }
	if err := h.ReportStatus(ctx, hub.Status{}); err != want {
		t.Fatal("asl xato yo'qoldi")
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("papka yaratildi", err)
	}
}
