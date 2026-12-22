package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testCA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"

func meshEnv(over map[string]string) func(string) string {
	m := map[string]string{
		"PUBLIC_ORIGIN": "https://hub", "HUB_WORKERS_OWNER": "go",
		"MESHCENTRAL_URL": "wss://mesh:4430/control.ashx", "MESHCENTRAL_USERNAME": "svc", "MESHCENTRAL_PASSWORD": "pw",
		"MESHCENTRAL_CA": testCA, "GATEWAY_PUBLIC_ORIGIN": "https://hub:8444",
	}
	for k, v := range over {
		if v == "<unset>" {
			delete(m, k)
		} else {
			m[k] = v
		}
	}
	return func(k string) string { return m[k] }
}

// MeshCentral faqat Go fon ishchilari egasi bo‘lganda: shlyuz, remote.revoke va reconciler bitta jarayonda bo‘lishi shart.
func TestLoadSettingsMeshOwner(t *testing.T) {
	for _, c := range []struct {
		name string
		env  map[string]string
		err  string
		mesh bool
	}{
		{"go owner with mesh", nil, "", true},
		{"nest owner with mesh", map[string]string{"HUB_WORKERS_OWNER": "nest"}, "MESHCENTRAL_URL requires HUB_WORKERS_OWNER=go", false},
		{"default owner with mesh", map[string]string{"HUB_WORKERS_OWNER": "<unset>"}, "MESHCENTRAL_URL requires HUB_WORKERS_OWNER=go", false},
		{"nest owner without mesh", map[string]string{"HUB_WORKERS_OWNER": "nest", "MESHCENTRAL_URL": "<unset>"}, "", false},
		{"go owner without mesh", map[string]string{"MESHCENTRAL_URL": "<unset>"}, "", false},
		{"http url", map[string]string{"MESHCENTRAL_URL": "https://mesh/control.ashx"}, "MESHCENTRAL_URL must be a wss:// URL", false},
		{"no path", map[string]string{"MESHCENTRAL_URL": "wss://mesh"}, "MESHCENTRAL_URL must be a wss:// URL", false},
		{"no username", map[string]string{"MESHCENTRAL_USERNAME": "<unset>"}, "MESHCENTRAL_USERNAME is required", false},
		{"no password", map[string]string{"MESHCENTRAL_PASSWORD": "<unset>"}, "MESHCENTRAL_PASSWORD is required", false},
		{"no ca", map[string]string{"MESHCENTRAL_CA": "<unset>"}, "MESHCENTRAL_CA is required", false},
		{"bad instance", map[string]string{"MESH_INSTANCE_ID": "a b"}, "MESH_INSTANCE_ID must be 1-64 letters, digits, _ or -", false},
		{"no gateway origin", map[string]string{"GATEWAY_PUBLIC_ORIGIN": "<unset>"}, "GATEWAY_PUBLIC_ORIGIN is required when MESHCENTRAL_URL is set", false},
		{"gateway origin path", map[string]string{"GATEWAY_PUBLIC_ORIGIN": "https://hub/x"}, "GATEWAY_PUBLIC_ORIGIN must be an https origin without a path", false},
		{"gateway port text", map[string]string{"GATEWAY_PORT": "x"}, "GATEWAY_PORT must be a port number", false},
		{"gateway port range", map[string]string{"GATEWAY_PORT": "70000"}, "GATEWAY_PORT must be a port number", false},
	} {
		s, err := loadSettings(meshEnv(c.env))
		if c.err == "" && err != nil || c.err != "" && (err == nil || err.Error() != c.err) || c.err == "" && (s.Mesh != nil) != c.mesh {
			t.Errorf("%s: %+v %v", c.name, s.Mesh, err)
		}
	}
	s, err := loadSettings(meshEnv(map[string]string{"GATEWAY_PORT": "9444", "MESH_INSTANCE_ID": "Campus_1"}))
	if err != nil || s.Mesh.GatewayPort != 9444 || s.Mesh.InstanceID != "Campus_1" || string(s.Mesh.CA) != testCA || s.Mesh.Username != "svc" {
		t.Fatalf("%+v %v", s.Mesh, err)
	}
	if s, _ := loadSettings(meshEnv(nil)); s.Mesh.GatewayPort != 8444 || s.Mesh.InstanceID != "local" {
		t.Fatalf("standartlar: %+v", s.Mesh)
	}
	// Docker secret: `_FILE` qiymati JS trim bilan o‘qiladi.
	file := filepath.Join(t.TempDir(), "pw")
	os.WriteFile(file, []byte("  secret\r\n"), 0o600)
	if s, err := loadSettings(meshEnv(map[string]string{"MESHCENTRAL_PASSWORD": "<unset>", "MESHCENTRAL_PASSWORD_FILE": file})); err != nil || s.Mesh.Password != "secret" {
		t.Fatalf("_FILE: %+v %v", s.Mesh, err)
	}
}

// Kampus: uchala sozlama birga, markaz manzili yo‘lsiz https origin.
func TestLoadSettingsCampus(t *testing.T) {
	const origin = "CENTRAL_URL must be an https origin without a path"
	const interval = "HUB_CAMPUS_SYNC_MS must be a whole number of milliseconds between 1 and 3600000"
	load := func(over map[string]string) (settings, error) {
		m := map[string]string{"CENTRAL_URL": "https://markaz", "CENTRAL_CA": testCA, "CAMPUS_KEY_FILE": "/kalit"}
		for k, v := range over {
			m[k] = v
		}
		return loadSettings(meshEnv(m))
	}
	for _, c := range []struct{ key, value, err string }{
		{"CENTRAL_URL", "http://markaz", origin},
		{"CENTRAL_URL", "https://markaz/yol", origin},
		{"CENTRAL_CA", "<unset>", "CENTRAL_CA_FILE is required when CENTRAL_URL is set"},
		{"CAMPUS_KEY_FILE", "<unset>", "CAMPUS_KEY_FILE is required when CENTRAL_URL is set"},
		{"HUB_CAMPUS_SYNC_MS", "0", interval},
		{"HUB_CAMPUS_SYNC_MS", "x", interval},
		{"HUB_CAMPUS_SYNC_MS", "3600001", interval},
	} {
		if _, err := load(map[string]string{c.key: c.value}); err == nil || err.Error() != c.err {
			t.Errorf("%s=%s: %v", c.key, c.value, err)
		}
	}
	s, err := load(map[string]string{"HUB_CAMPUS_SYNC_MS": "300"})
	if err != nil || s.Central == nil || s.Central.CentralURL != "https://markaz" || s.Central.KeyFile != "/kalit" || s.CampusSync != 300*time.Millisecond {
		t.Fatalf("%+v %v", s.Central, err)
	}
	if s, err := load(map[string]string{"CENTRAL_URL": "<unset>"}); err != nil || s.Central != nil {
		t.Fatalf("kampussiz: %+v %v", s.Central, err)
	}
}

// route_usage nomi: bo‘shliqsiz va `route_usage` yozdira olmaydi; standart "hub" (konteyner ID si emas).
func TestLoadSettingsHubName(t *testing.T) {
	if s, err := loadSettings(meshEnv(nil)); err != nil || s.HubName != "hub" {
		t.Fatalf("%q %v", s.HubName, err)
	}
	if s, err := loadSettings(meshEnv(map[string]string{"HUB_NAME": "kampus-2.hub-1"})); err != nil || s.HubName != "kampus-2.hub-1" {
		t.Fatalf("%q %v", s.HubName, err)
	}
	for _, bad := range []string{"hub 1", "route_usage", "a\nb", strings.Repeat("a", 65)} {
		if _, err := loadSettings(meshEnv(map[string]string{"HUB_NAME": bad})); err == nil {
			t.Errorf("%q qabul qilindi", bad)
		}
	}
}

func TestGatewayAddr(t *testing.T) {
	if addr, err := gatewayAddr("127.0.0.1:9443", 8444); err != nil || addr != "127.0.0.1:8444" {
		t.Fatal(addr, err)
	}
	if _, err := gatewayAddr("127.0.0.1:8444", 8444); err == nil || !strings.Contains(err.Error(), "GATEWAY_PORT must differ from API_PORT") {
		t.Fatal(err)
	}
	if addr, err := gatewayAddr("[::1]:9443", 8444); err != nil || addr != "[::1]:8444" {
		t.Fatal(addr, err)
	}
}

// Shlyuz faqat HTTP/1.1 taklif qiladi: Go standart TLS serveri h2 ni yoqardi (Node https’da yo‘q).
func TestGatewayServerIsHTTP1(t *testing.T) {
	srv := gatewayServer(":0", nil)
	if srv.TLSNextProto == nil || len(srv.TLSNextProto) != 0 || len(srv.TLSConfig.NextProtos) != 1 || srv.TLSConfig.NextProtos[0] != "http/1.1" ||
		srv.WriteTimeout != 0 {
		t.Fatalf("%+v", srv)
	}
}

// config.ts `software`: PACKAGES_DIR bo‘lmasa ombor yo‘q; noshirlar ro‘yxati normallashtiriladi; yaroqsiz qiymat rad etiladi.
func TestLoadSettingsSoftware(t *testing.T) {
	env := func(over map[string]string) func(string) string {
		over["PUBLIC_ORIGIN"] = "https://hub"
		return func(k string) string { return over[k] }
	}
	const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
	if s, err := loadSettings(env(map[string]string{})); err != nil || s.Software != nil {
		t.Fatalf("%+v %v", s.Software, err)
	}
	s, err := loadSettings(env(map[string]string{"PACKAGES_DIR": "/p", "UPDATE_PUBLIC_KEY": key,
		"SOFTWARE_PUBLISHERS": " 01:23 456789012345678901234567890123456789 ; \u200eABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD ,"}))
	want := "0123456789012345678901234567890123456789 abcdefabcdefabcdefabcdefabcdefabcdefabcd"
	if err != nil || s.Software.Dir != "/p" || s.Software.MaxBytes != 1<<31-1 || s.Software.UpdateKey != key ||
		strings.Join(s.Software.Publishers, " ") != want {
		t.Fatalf("%+v %v", s.Software, err)
	}
	for name, c := range map[string]struct {
		env map[string]string
		err string
	}{
		"hajm":   {map[string]string{"SOFTWARE_MAX_BYTES": "0"}, "SOFTWARE_MAX_BYTES must be a positive integer up to 2147483648"},
		"nashir": {map[string]string{"SOFTWARE_PUBLISHERS": "abc"}, "SOFTWARE_PUBLISHERS must be certificate thumbprints (40 hex digits), separated by commas"},
		"kalit":  {map[string]string{"UPDATE_PUBLIC_KEY": "xyz"}, "UPDATE_PUBLIC_KEY must be a base64 Ed25519 public key"},
	} {
		if _, err := loadSettings(env(c.env)); err == nil || err.Error() != c.err {
			t.Errorf("%s: %v", name, err)
		}
	}
}
