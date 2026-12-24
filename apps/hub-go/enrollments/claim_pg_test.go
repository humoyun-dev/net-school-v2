package enrollments

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/testdb"
)

type claimFixture struct {
	*testdb.Classroom
	t     *testing.T
	s     *Service
	admin *access.Actor
	at    time.Time
}

func newClaim(t *testing.T) *claimFixture {
	c := testdb.NewClassroom(t)
	f := &claimFixture{Classroom: c, t: t, at: time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC),
		admin: &access.Actor{UserID: c.Admin, OrganizationID: c.Org, Assignments: []access.Assignment{{Role: access.RoleSchoolAdmin, OrganizationID: c.Org}}}}
	clock := func() time.Time { return f.at }
	f.s = &Service{DB: c.DB, Now: clock, Throttle: identity.NewThrottle(clock)}
	return f
}

type signer struct {
	public string
	key    ed25519.PrivateKey
}

func newSigner(t *testing.T) signer {
	t.Helper()
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	return signer{base64.RawURLEncoding.EncodeToString(der), private}
}

func (s signer) proof(token string) string {
	return base64.RawURLEncoding.EncodeToString(ed25519.Sign(s.key, []byte("NSCLAIM1\n"+token+"\n"+s.public)))
}

// input machine bo‘sh bo‘lsa bir martalik token claim’i; helper nil — helper kalitisiz.
func (f *claimFixture) input(token string, device signer, helper *signer, machine string) ClaimInput {
	f.t.Helper()
	report, err := jsonord.Parse([]byte(`{"os":"windows"}`))
	if err != nil {
		f.t.Fatal(err)
	}
	in := ClaimInput{Token: token, PublicKey: device.public, Proof: device.proof(token), Hostname: "pc-1", Report: report.(*jsonord.Obj)}
	if helper != nil {
		proof := helper.proof(token)
		in.HelperPublicKey, in.HelperProof = &helper.public, &proof
	}
	if machine != "" {
		windows := "windows"
		in.Platform, in.MachineID = &windows, &machine
	}
	return in
}

func (f *claimFixture) claim(in ClaimInput) (*Claimed, error) {
	return f.s.Claim(f.t.Context(), in, "10.0.0.1", "corr")
}

func (f *claimFixture) must(in ClaimInput) *Claimed {
	f.t.Helper()
	got, err := f.claim(in)
	if err != nil {
		f.t.Fatal(err)
	}
	return got
}

// refused rad javobi kodi[/sababi]; want bilan solishtiriladi va yangi qurilma paydo bo‘lmaydi.
func (f *claimFixture) refused(name string, in ClaimInput, want string) {
	f.t.Helper()
	before := f.count(`SELECT count(*) FROM devices`)
	_, err := f.claim(in)
	var api *httpx.APIError
	if !errors.As(err, &api) {
		f.t.Fatalf("%s: rad kutilgan edi: %v", name, err)
	}
	got := api.Code
	if api.Reason != "" {
		got += "/" + api.Reason
	}
	if got != want {
		f.t.Fatalf("%s: %s, kutilgan %s", name, got, want)
	}
	if after := f.count(`SELECT count(*) FROM devices`); after != before {
		f.t.Fatalf("%s: qurilmalar %d -> %d", name, before, after)
	}
}

func (f *claimFixture) count(query string, args ...any) (n int) {
	f.t.Helper()
	if err := f.DB.QueryRow(query, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f *claimFixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.DB.Exec(query, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *claimFixture) oneTime() string {
	f.t.Helper()
	made, err := f.s.Create(f.t.Context(), f.admin, "corr", CreateInput{SiteID: f.Site, RoomID: &f.Room})
	if err != nil {
		f.t.Fatal(err)
	}
	return made.Token
}

func (f *claimFixture) roomToken(max *int64) string {
	f.t.Helper()
	made, err := f.s.CreateChromeos(f.t.Context(), f.admin, "corr", CreateInput{SiteID: f.Site, RoomID: &f.Room, TTL: day, MaxDevices: max, Platform: "windows"})
	if err != nil {
		f.t.Fatal(err)
	}
	return made.Value
}

const claimAudits = `SELECT count(*) FROM audit_events WHERE action = 'device.claim'`

// Javobi yo‘qolgan claim qayta yuborilsa o‘sha qurilma qaytadi; boshqa kalit yoki yaroqsiz token uchun hech narsa o‘zgarmagan.
func TestClaimReplayOneTimeToken(t *testing.T) {
	f := newClaim(t)
	device, helper, stranger := newSigner(t), newSigner(t), newSigner(t)
	token := f.oneTime()
	in := f.input(token, device, &helper, "")
	first := f.must(in)
	if again := f.must(in); *again != *first {
		t.Fatalf("%+v, avval %+v", again, first)
	}
	if n := f.count(claimAudits); n != 1 {
		t.Fatalf("audit: %d", n)
	}

	const spent = "unauthenticated"
	f.refused("boshqa qurilma kaliti", f.input(token, stranger, &helper, ""), spent)
	f.refused("boshqa helper kaliti", f.input(token, device, &stranger, ""), spent)
	f.refused("helper kalitisiz", f.input(token, device, nil, ""), spent)
	forged := in
	forged.Proof = stranger.proof(token)
	f.refused("soxta proof", forged, spent)
	other := f.oneTime()
	f.refused("boshqa token", f.input(other, device, &helper, ""), "conflict")
	if n := f.count(`SELECT count(*) FROM enrollments WHERE claimed_at IS NULL`); n != 1 {
		t.Fatalf("rad etilgan token sarflandi: %d", n)
	}
	f.exec(`UPDATE enrollments SET revoked_at = $1 WHERE device_id IS NOT NULL`, f.at)
	f.refused("bekor qilingan", in, spent)
	f.exec(`UPDATE enrollments SET revoked_at = NULL`)
	f.at = f.at.Add(defaultTTL)
	f.refused("muddati o‘tgan", in, spent)
	f.at = f.at.Add(-time.Millisecond)
	f.must(in) // muddat tugashidan oldin hali takror
	f.exec(`UPDATE devices SET retired_at = $1`, f.at)
	f.refused("chiqarilgan", in, spent)

	// Helper kalitisiz ro‘yxatdan o‘tgan qurilma: takrorga helper kaliti qo‘shib bo‘lmaydi.
	plain, bare := newSigner(t), f.oneTime()
	noHelper := f.input(bare, plain, nil, "")
	if a, b := f.must(noHelper), f.must(noHelper); *a != *b {
		t.Fatalf("%+v %+v", a, b)
	}
	f.refused("helper qo‘shildi", f.input(bare, plain, &stranger, ""), spent)
}

func TestClaimReplayRoomToken(t *testing.T) {
	f := newClaim(t)
	device, helper, stranger := newSigner(t), newSigner(t), newSigner(t)
	one := int64(1)
	token := f.roomToken(&one)
	in := f.input(token, device, &helper, "guid-1")
	first := f.must(in)
	// Chegara to‘lgan (1 ta qurilma), takror esa yangi qurilma emas.
	if again := f.must(in); *again != *first {
		t.Fatalf("%+v, avval %+v", again, first)
	}
	if n := f.count(claimAudits); n != 1 {
		t.Fatalf("audit: %d", n)
	}

	const taken = "conflict/already_enrolled"
	f.refused("boshqa qurilma kaliti", f.input(token, stranger, &helper, "guid-1"), taken)
	f.refused("boshqa helper kaliti", f.input(token, device, &stranger, "guid-1"), taken)
	f.refused("helper kalitisiz", f.input(token, device, nil, "guid-1"), taken)
	f.refused("boshqa kompyuter", f.input(token, device, &helper, "guid-2"), "conflict/token_device_limit")
	f.refused("boshqa xona tokeni", f.input(f.roomToken(nil), device, &helper, "guid-1"), taken)
	f.exec(`UPDATE chromeos_enrollment_tokens SET revoked_at = $1`, f.at)
	f.refused("bekor qilingan", in, "unauthenticated")
	f.exec(`UPDATE chromeos_enrollment_tokens SET revoked_at = NULL`)
	f.at = f.at.Add(day)
	f.refused("muddati o‘tgan", in, "unauthenticated")
	f.at = f.at.Add(-day)
	f.exec(`UPDATE devices SET retired_at = $1`, f.at)
	f.refused("chiqarilgan", in, "conflict")
}

// Mijoz 10 s da taslim bo‘lib qayta uringanda hub birinchi claim’ni hali yozayotgan bo‘lishi mumkin: ikkisi ham bitta qurilma.
func TestClaimReplayRacesFirstClaim(t *testing.T) {
	f := newClaim(t)
	for name, in := range map[string]ClaimInput{
		"bir martalik": f.input(f.oneTime(), newSigner(t), nil, ""),
		"xona tokeni":  f.input(f.roomToken(nil), newSigner(t), nil, "guid-1"),
	} {
		before := f.count(`SELECT count(*) FROM devices`)
		got := make([]*Claimed, 6)
		var wg sync.WaitGroup
		for i := range got {
			wg.Go(func() {
				var err error
				if got[i], err = f.claim(in); err != nil {
					t.Errorf("%s: %v", name, err)
				}
			})
		}
		wg.Wait()
		if t.Failed() {
			return
		}
		for _, c := range got {
			if *c != *got[0] {
				t.Fatalf("%s: %+v %+v", name, c, got[0])
			}
		}
		if n := f.count(`SELECT count(*) FROM devices`) - before; n != 1 {
			t.Fatalf("%s: %d qurilma", name, n)
		}
	}
	if n := f.count(claimAudits); n != 2 {
		t.Fatalf("audit: %d", n)
	}
}
