package deviceauth

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
)

// Companion RequestSigner yaratgan sinov namunasi. Faqat ochiq kalit va imzo saqlanadi.
const (
	testID        = "11111111-2222-4333-8444-555555555555"
	testURI       = "/api/v1/device/commands/11111111-2222-4333-8444-666666666666/receipt?a=x%2Fy+z&b=01"
	testBody      = "{ \"status\": \"succeeded\" }\n"
	testMS        = 1_800_000_000_000
	testStamp     = "1800000000000"
	testKey       = "MCowBQYDK2VwAyEAhoCIxF1sWjjh_QL_5_u2OuhgKYqtZqDiVe2uYokV6go"
	testSignature = "RJxgfTt9AKLYkftFguVOdBLF1Hu1wYPU1A1iRZikDUSCMeF4mlajzACDcnZS_eX-kCTCoAinuSWnCUfHLuXdCQ"
)

func request() *http.Request {
	r := httptest.NewRequest(http.MethodPost, testURI, strings.NewReader(testBody))
	r.Header.Set("X-Ns-Device-Id", testID)
	r.Header.Set("X-Ns-Timestamp", testStamp)
	r.Header.Set("X-Ns-Signature", testSignature)
	return r
}

func decode(t *testing.T, value string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestCompanionSignature(t *testing.T) {
	key, sig := decode(t, testKey), decode(t, testSignature)
	for _, tc := range []struct {
		method, uri, stamp, body string
		ok                       bool
	}{
		{"POST", testURI, testStamp, testBody, true},
		{"PUT", testURI, testStamp, testBody, false},
		{"POST", strings.Replace(testURI, "%2F", "/", 1), testStamp, testBody, false},
		{"POST", testURI, "0" + testStamp, testBody, false},
		{"POST", testURI, testStamp, strings.TrimSpace(testBody), false},
	} {
		if validSignature(key, tc.method, tc.uri, tc.stamp, []byte(tc.body), sig) != tc.ok {
			t.Fatal("Companion imzosining usul, URI, vaqt yoki asl tanaga bog‘lanishi buzildi")
		}
	}
	if validSignature(key[:len(key)-1], "POST", testURI, testStamp, []byte(testBody), sig) {
		t.Fatal("Chala SPKI kaliti qabul qilindi")
	}
}

func TestVerifyHeaders(t *testing.T) {
	// Yopiq pool: to‘g‘ri sarlavhalar SQL gacha boradi, SQL xatosi 401 bo‘lib ketmaydi.
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	now := time.UnixMilli(testMS)
	check := func(r *http.Request, at time.Time, wantAuthError bool) {
		t.Helper()
		got, err := Verify(t.Context(), db, r, []byte(testBody), at)
		if got != (Device{}) || err == nil || errors.Is(err, ErrUnauthenticated) != wantAuthError {
			t.Fatalf("Kutilmagan natija: device=%v err=%v", got, err)
		}
	}
	check(request(), now.Add(-30*time.Second), false)
	r := request()
	r.Header.Set("X-Ns-Signer", "companion")
	check(r, now.Add(30*time.Second), false)
	check(r, now.Add(30001*time.Millisecond), true)
	check(r, now.Add(-30001*time.Millisecond), true)
	for _, name := range []string{"X-Ns-Device-Id", "X-Ns-Timestamp", "X-Ns-Signature", "X-Ns-Signer"} {
		r := request()
		r.Header.Set("X-Ns-Signer", "companion")
		r.Header.Add(name, r.Header.Get(name))
		check(r, now, true)
	}
	for _, tc := range []struct{ name, value string }{
		{"X-Ns-Signer", "helper"}, {"X-Ns-Signer", ""}, {"X-Ns-Signer", "companion, companion"},
		{"X-Ns-Device-Id", "invalid"}, {"X-Ns-Timestamp", "+" + testStamp},
		{"X-Ns-Timestamp", "0000" + testStamp}, {"X-Ns-Signature", ""}, {"X-Ns-Signature", strings.Repeat(".", 86)},
	} {
		r := request()
		r.Header.Set(tc.name, tc.value)
		check(r, now, true)
	}
	r = request()
	r.ContentLength++
	check(r, now, true)
}

func TestVerifyPostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("PostgreSQL sinovi uchun TEST_DATABASE_URL kerak")
	}
	db, err := sql.Open("postgres", url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Vaqtinchalik jadval faqat shu ulanishga tegishli.
	db.SetMaxOpenConns(1)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TEMP TABLE devices(id uuid PRIMARY KEY, organization_id uuid NOT NULL, site_id uuid NOT NULL,
		public_key bytea NOT NULL, key_fingerprint text NOT NULL, retired_at timestamptz, last_signed_ts bigint)`)
	checkDenied := func(device Device, err error) {
		t.Helper()
		if device != (Device{}) || !errors.Is(err, ErrUnauthenticated) {
			t.Fatalf("Rad etilishi kerak: %v %v", device, err)
		}
	}
	r, body, now := request(), []byte(testBody), time.UnixMilli(testMS)
	verify := func() (Device, error) { return Verify(t.Context(), db, r, body, now) }
	checkDenied(verify())
	key := decode(t, testKey)
	want := Device{ID: testID, OrganizationID: "11111111-0000-4000-8000-000000000001",
		SiteID: "11111111-0000-4000-8000-000000000002", KeyFingerprint: fmt.Sprintf("%x", sha256.Sum256(key))}
	exec(`INSERT INTO pg_temp.devices(id,organization_id,site_id,public_key,key_fingerprint) VALUES ($1,$2,$3,$4,$5)`,
		want.ID, want.OrganizationID, want.SiteID, key, want.KeyFingerprint)

	r.Method = "PUT"
	checkDenied(verify())
	r.Method = "POST"
	got, err := verify()
	if got != want || err != nil {
		t.Fatalf("Companion so‘rovi: %v %v", got, err)
	}
	checkDenied(verify())
	exec("UPDATE pg_temp.devices SET last_signed_ts = $1", testMS+1)
	checkDenied(verify())
	exec("UPDATE pg_temp.devices SET last_signed_ts = $1", testMS-1)
	r.Header.Set("X-Ns-Signer", "companion")
	if got, err := verify(); got != want || err != nil {
		t.Fatalf("Yangiroq timestamp: %v %v", got, err)
	}

	// Imzo tekshirilgach, yozishdan oldin kalit almashishi yoki qurilma chiqarilishi.
	rotated := decode(t, "MCowBQYDK2VwAyEAZg27QZ_heG8rg4Dgzv5GD5vrrvbkzP3w8Wo8FJoXiIY")
	want.KeyFingerprint = fmt.Sprintf("%x", sha256.Sum256(rotated))
	exec("UPDATE pg_temp.devices SET public_key = $1, key_fingerprint = $2, last_signed_ts = NULL", rotated, want.KeyFingerprint)
	checkDenied(acceptTimestamp(t.Context(), db, testID, key, testMS))
	checkDenied(verify())
	r.Header.Set("X-Ns-Signature", "6fIL0s0bATuEKlnuMlUKVDU_WEYGmKbsYpjbDPmyLkcADhfBCrMXoR04gzi8Q13Ei15wlVGxNplawvwinLBNAQ")
	if got, err := verify(); got != want || err != nil {
		t.Fatalf("Qayta ro‘yxatdan o‘tgan qurilmaning kalit izi: %v %v", got, err)
	}
	exec("UPDATE pg_temp.devices SET retired_at = now()")
	checkDenied(acceptTimestamp(t.Context(), db, testID, rotated, testMS+1))
	checkDenied(verify())
	var counter int64
	if err := db.QueryRow("SELECT last_signed_ts FROM pg_temp.devices").Scan(&counter); err != nil || counter != testMS {
		t.Fatalf("Rad etilgan so‘rov hisoblagichni o‘zgartirdi: %v %v", counter, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Verify(ctx, db, r, body, now); !errors.Is(err, context.Canceled) {
		t.Fatalf("SQL konteksti: %v", err)
	}
}

func TestDecodeBase64URL(t *testing.T) {
	// Node Buffer.from(…, 'base64url') bilan solishtirilgan qiymatlar.
	for in, want := range map[string]string{"QQ": "41", "QR": "41", "QQA": "4100", "Q": "", "QQQQQ": "410410"} {
		if got := fmt.Sprintf("%x", DecodeBase64URL(in)); got != want {
			t.Errorf("%q: %s, kutilgan %s", in, got, want)
		}
	}
}

// Helper imzosi: faqat `X-Ns-Signer: helper`, helper kaliti (base64url matn) va alohida hisoblagich; Companion imzosi o‘tmaydi.
func TestVerifyHelperPostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("PostgreSQL sinovi uchun TEST_DATABASE_URL kerak")
	}
	db, err := sql.Open("postgres", url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TEMP TABLE devices(id uuid PRIMARY KEY, organization_id uuid NOT NULL, site_id uuid NOT NULL,
		public_key bytea NOT NULL, key_fingerprint text NOT NULL, retired_at timestamptz, last_signed_ts bigint,
		helper_public_key text, helper_last_signed_ts bigint)`)
	companionPub, companionKey, _ := ed25519.GenerateKey(nil)
	helperPub, helperKey, _ := ed25519.GenerateKey(nil)
	der := func(pub ed25519.PublicKey) []byte {
		b, err := x509.MarshalPKIXPublicKey(pub)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	exec(`INSERT INTO pg_temp.devices(id, organization_id, site_id, public_key, key_fingerprint) VALUES ($1, $2, $2, $3, 'fp')`,
		testID, "11111111-0000-4000-8000-000000000001", der(companionPub))
	now := time.UnixMilli(testMS)
	stamp := testMS
	signed := func(key ed25519.PrivateKey, signer string) *http.Request {
		stamp++
		r := httptest.NewRequest(http.MethodGet, "/api/v1/device/helper/lock-state", nil)
		ts := strconv.FormatInt(int64(stamp), 10)
		input := fmt.Sprintf("NSDEV1\nGET\n/api/v1/device/helper/lock-state\n%s\n%x", ts, sha256.Sum256(nil))
		r.Header.Set("X-Ns-Device-Id", testID)
		r.Header.Set("X-Ns-Timestamp", ts)
		r.Header.Set("X-Ns-Signature", base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, []byte(input))))
		if signer != "" {
			r.Header.Set("X-Ns-Signer", signer)
		}
		return r
	}
	denied := func(r *http.Request) {
		t.Helper()
		if _, err := VerifyHelper(t.Context(), db, r, nil, now); !errors.Is(err, ErrUnauthenticated) {
			t.Fatalf("rad etilishi kerak: %v", err)
		}
	}
	// Helper kaliti yo‘q qurilma.
	denied(signed(helperKey, "helper"))
	exec(`UPDATE pg_temp.devices SET helper_public_key = $1`, base64.RawURLEncoding.EncodeToString(der(helperPub)))
	denied(signed(helperKey, ""))
	denied(signed(companionKey, "helper"))
	r := signed(helperKey, "helper")
	if d, err := VerifyHelper(t.Context(), db, r, nil, now); err != nil || d.ID != testID {
		t.Fatalf("helper: %v %v", d, err)
	}
	denied(r) // takror
	// Companion yo‘li helper imzosini qabul qilmaydi; hisoblagichlar alohida.
	if _, err := Verify(t.Context(), db, signed(helperKey, "helper"), nil, now); !errors.Is(err, ErrUnauthenticated) {
		t.Fatalf("companion yo‘li: %v", err)
	}
	if _, err := Verify(t.Context(), db, signed(companionKey, ""), nil, now); err != nil {
		t.Fatalf("companion: %v", err)
	}
	var companionTS, helperTS int64
	if err := db.QueryRow(`SELECT last_signed_ts, helper_last_signed_ts FROM pg_temp.devices`).Scan(&companionTS, &helperTS); err != nil ||
		companionTS != int64(stamp) || helperTS != int64(stamp-2) {
		t.Fatalf("hisoblagichlar: %d %d %v", companionTS, helperTS, err)
	}
}

// DeviceUploadGuard: imzo bo‘sh tana ustida, tana oqimi o‘qilmaydi, shuning uchun Content-Length bilan kelgan so‘rov ham SQL gacha
// boradi (Verify esa uzunlik o‘qilgan baytlarga teng bo‘lmasa 401 beradi).
func TestVerifyUploadSkipsTheBodyLengthCheck(t *testing.T) {
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	now := time.UnixMilli(testMS)
	r := request()
	if r.ContentLength == 0 {
		t.Fatal("sinov so‘rovi tanali bo‘lishi kerak")
	}
	if _, err := Verify(t.Context(), db, r, nil, now); !errors.Is(err, ErrUnauthenticated) {
		t.Fatalf("Verify: %v", err)
	}
	if _, err := VerifyUpload(t.Context(), db, r, now); err == nil || errors.Is(err, ErrUnauthenticated) {
		t.Fatalf("VerifyUpload SQL gacha borishi kerak: %v", err)
	}
}
