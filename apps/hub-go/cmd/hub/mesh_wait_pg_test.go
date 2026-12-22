package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/gateway"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

type slowInstaller struct{ wait time.Duration }

func (s slowInstaller) Installer(context.Context, string, string) (string, []byte, error) {
	time.Sleep(s.wait)
	return "mesh//g1", []byte("MZ-installer"), nil
}

// MeshCentral javobini kutadigan har bir so‘rov server yozish muddatidan (hubda 10 s) uzoq kutsa ham to‘liq javob beradi.
// Muddat uzaytirilmasa mijoz hech narsa olmaydi (EOF), ish esa serverda bajarilib, audit «succeeded» yoziladi.
func TestMeshCentralWaitsOutliveTheWriteLimit(t *testing.T) {
	const writeLimit, meshDelay = 250 * time.Millisecond, 600 * time.Millisecond
	c := testdb.NewClassroom(t)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := c.DB.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	// Default domen (''): o'rnatuvchi faqat shunday binoga beriladi.
	exec(`UPDATE sites SET mesh_domain_id = '' WHERE id = $1`, c.Site)
	fake := meshcentral.NewFake()
	fake.SetGroup(devices.SiteGroupName("A bino"), "mesh//g1")
	fake.BeforeList = func() { time.Sleep(meshDelay) }
	mesh := &remotesessions.Mesh{Factory: fake.Factory, InstanceID: "local"}
	device := c.Device(t, c.Room, nil)
	fake.SetNode("node-pc", meshcentral.FakeNode{Name: "pc", Online: true})
	lesson := c.Lesson(t, c.Room, c.Teacher, time.Now())

	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	fingerprint := sha256.Sum256(der)
	exec(`UPDATE devices SET public_key = $2, key_fingerprint = $3 WHERE id = $1`, device, der, hex.EncodeToString(fingerprint[:]))

	sessions := &remotesessions.Service{DB: c.DB, Mesh: mesh,
		Gateway: gateway.New(gateway.Options{Upstream: &gateway.FakeUpstream{}, PublicOrigin: "https://gw.example"})}
	routes := devices.Routes(devices.Deps{DB: c.DB, Mesh: mesh, MeshAgents: slowInstaller{meshDelay}})
	routes = append(routes, remotesessions.Routes(sessions)...)
	routes = append(routes, power.Routes(power.Deps{DB: c.DB, Mesh: mesh})...)
	actor := &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: "school_admin", OrganizationID: c.Org}}}
	mux := http.NewServeMux()
	for _, route := range routes {
		mux.HandleFunc(route.Method+" "+route.Pattern, func(w http.ResponseWriter, r *http.Request) {
			route.Handle(&httpx.Ctx{W: w, R: r, DB: c.DB, Actor: actor, CorrelationID: "corr"})
		})
	}
	server := httptest.NewUnstartedServer(mux)
	server.Config.WriteTimeout = writeLimit
	server.Start()
	defer server.Close()
	// Keep-alive bo'lsa Go mijozi `Idempotency-Key`li POST ni yangi ulanishda jimgina qayta yuboradi va uzilish ko'rinmay qoladi.
	client := server.Client()
	client.Transport.(*http.Transport).DisableKeepAlives = true

	stamp := time.Now().UnixMilli()
	for _, x := range []struct {
		name, method, path, body string
		signed                   bool
		status                   int
		contains                 string
	}{
		// Tartib muhim: bog‘lanish keyingi so‘rovlar uchun qurilmani MeshCentral node’iga ulaydi.
		{"mesh nodes", "GET", "/api/v1/sites/" + c.Site + "/mesh-nodes", "", false, 200, "node-pc"},
		{"auto bind", "POST", "/api/v1/device/mesh-binding/auto", "", true, 200, "node-pc"},
		{"bind", "PUT", "/api/v1/devices/" + device + "/mesh-binding", `{"meshNodeId":"node-pc"}`, false, 200, device},
		{"room roster", "GET", "/api/v1/rooms/" + c.Room + "/devices", "", false, 200, `"online"`},
		{"site roster", "GET", "/api/v1/sites/" + c.Site + "/devices", "", false, 200, `"online"`},
		{"power preview", "POST", "/api/v1/power-actions/preview", `{"type":"reboot","scope":{"kind":"rooms","roomIds":["` + c.Room + `"]}}`, false, 200, `"agentOnline":1`},
		{"lesson remote session", "POST", "/api/v1/lessons/" + lesson + "/remote-sessions", `{"deviceId":"` + device + `","mode":"view"}`, false, 201, `"active"`},
		{"device remote session", "POST", "/api/v1/devices/" + device + "/remote-sessions", `{"mode":"view"}`, false, 201, `"active"`},
		{"mesh agent installer", "GET", "/api/v1/device/mesh-agent?arch=x64", "", true, 200, "MZ-installer"},
	} {
		t.Run(x.name, func(t *testing.T) {
			request, err := http.NewRequest(x.method, server.URL+x.path, strings.NewReader(x.body))
			if err != nil {
				t.Fatal(err)
			}
			if x.body != "" {
				request.Header.Set("Content-Type", "application/json")
			}
			request.Header.Set("Idempotency-Key", "mesh-wait-"+strconv.Itoa(len(x.path))+x.name[:1])
			if x.signed {
				stamp++
				text := strconv.FormatInt(stamp, 10)
				request.Header.Set("X-Ns-Device-Id", device)
				request.Header.Set("X-Ns-Timestamp", text)
				request.Header.Set("X-Ns-Signature", base64.RawURLEncoding.EncodeToString(
					ed25519.Sign(private, deviceauth.SigningInput(x.method, request.URL.RequestURI(), text, []byte(x.body)))))
			}
			response, err := client.Do(request)
			if err != nil {
				t.Fatalf("javob kelmadi: %v", err)
			}
			defer response.Body.Close()
			body, err := io.ReadAll(response.Body)
			if err != nil || response.StatusCode != x.status || !strings.Contains(string(body), x.contains) {
				t.Fatalf("%d %s %v", response.StatusCode, body, err)
			}
		})
	}
}
