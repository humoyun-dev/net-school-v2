package receipts

import (
	"database/sql"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

func installSessionSQL(t *testing.T, db *sql.DB) {
	t.Helper()
	body, err := os.ReadFile("../prototype/message-notify.sql")
	if err != nil {
		t.Fatal(err)
	}
	execReceiptSQL(t, db, string(body))
}

func testGateway(t *testing.T, db *sql.DB) *MessageGateway {
	t.Helper()
	g, err := OpenMessageGateway(t.Context(), db)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(g.Close)
	return g
}

func testClaim(t *testing.T, db *sql.DB, g *MessageGateway, d deviceauth.Device) MessageSession {
	t.Helper()
	s, err := ClaimMessageSession(t.Context(), db, g.ID, d)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func terminateTestGateway(t *testing.T, db *sql.DB, id int) {
	t.Helper()
	var terminated bool
	if err := db.QueryRowContext(t.Context(), `SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity
		WHERE datname=current_database() AND application_name='netschool-b01-control:' || $1::int::text`,
		id).Scan(&terminated); err != nil || !terminated {
		t.Fatalf("nazorat backend: %v", err)
	}
}

func TestMessageOwnership(t *testing.T) {
	db := receiptTestDB(t)
	installSessionSQL(t, db)
	ctx := t.Context()
	a, b := testGateway(t, db), testGateway(t, db)
	var d deviceauth.Device
	d.KeyFingerprint = "fixture-a"
	if err := db.QueryRowContext(ctx, `
		WITH org AS (INSERT INTO organizations (name) VALUES ('lab') RETURNING id),
		site AS (INSERT INTO sites (organization_id,name) SELECT id,'site' FROM org RETURNING organization_id,id)
		INSERT INTO devices (organization_id,site_id,key_fingerprint,hostname,public_key)
		SELECT organization_id,id,$1,'fixture','fixture' FROM site RETURNING id,organization_id,site_id`,
		d.KeyFingerprint).Scan(&d.ID, &d.OrganizationID, &d.SiteID); err != nil {
		t.Fatal(err)
	}
	type result struct {
		session MessageSession
		err     error
	}
	claims := make(chan result, 2)
	for _, g := range []*MessageGateway{a, b} {
		go func() { s, err := ClaimMessageSession(ctx, db, g.ID, d); claims <- result{s, err} }()
	}
	first, second := <-claims, <-claims
	if first.err != nil {
		first, second = second, first
	}
	if first.err != nil || !errors.Is(second.err, ErrSessionBusy) {
		t.Fatalf("bitta egani kutdik: %v, %v", first.err, second.err)
	}
	old := first.session
	winner, other := a, b
	if old.GatewayID == b.ID {
		winner, other = b, a
	}
	if _, err := ClaimMessageSession(ctx, db, winner.ID, d); !errors.Is(err, ErrSessionBusy) {
		t.Fatalf("bir shlyuzdagi takroriy ulanish: %v", err)
	}
	// Nazorat backendini uzamiz, Go va pool esa ishlashda davom etadi.
	terminateTestGateway(t, db, winner.ID)
	if _, err := old.TakeMessage(ctx, db, time.Now()); !errors.Is(err, ErrSessionLost) {
		t.Fatalf("o‘lgan shlyuz: %v", err)
	}
	if _, err := ClaimMessageSession(ctx, db, winner.ID, d); !errors.Is(err, ErrSessionLost) {
		t.Fatalf("eski avlod: %v", err)
	}
	replacement := testClaim(t, db, other, d)
	if err := old.Release(ctx, db); err != nil {
		t.Fatal(err)
	}
	assertOwner := func(s MessageSession) {
		t.Helper()
		if err := s.WhileOwner(ctx, db, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	assertOwner(replacement)
	newDevice := d
	newDevice.KeyFingerprint = "fixture-b"
	execReceiptSQL(t, db, "UPDATE devices SET key_fingerprint=$1 WHERE id=$2", newDevice.KeyFingerprint, d.ID)
	newKey := testClaim(t, db, testGateway(t, db), newDevice)
	if _, err := ClaimMessageSession(ctx, db, other.ID, d); !errors.Is(err, deviceauth.ErrUnauthenticated) {
		t.Fatalf("rotatsiyadan oldingi imzolangan ulanish: %v", err)
	}
	if err := replacement.WhileOwner(ctx, db, func() error { t.Fatal("eski socketga yozildi"); return nil }); !errors.Is(err, ErrSessionLost) {
		t.Fatalf("rotatsiyadan oldingi sessiya: %v", err)
	}
	if err := replacement.Release(ctx, db); err != nil {
		t.Fatal(err)
	}
	assertOwner(newKey)
}
