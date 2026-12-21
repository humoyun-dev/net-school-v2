package auditlog

import (
	"encoding/base64"
	"net/url"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
)

func q(t *testing.T, raw string) (query, bool) {
	t.Helper()
	return parseQuery(httpx.ParseQuery(raw))
}

// auditQuerySchema: z.coerce.number() JS Number() kabi o‘qiydi.
func TestParseQueryLimit(t *testing.T) {
	valid := map[string]int{"": 50, "limit=1": 1, "limit=200": 200, "limit=%2010%20": 10, "limit=1e1": 10, "limit=0x10": 16,
		"limit=5.0": 5, "limit[]=6": 50, "limit[0]=7": 50, "limit=%31": 1, "limit=1+": 1, "limit=%0A5": 5, "limit=%2B7": 7, "limit=.5e1": 5, "limit=0b11": 3, "limit=0o10": 8}
	for raw, want := range valid {
		got, ok := q(t, raw)
		if !ok || got.limit != want {
			t.Errorf("%q: %d %v, kutilgan %d", raw, got.limit, ok, want)
		}
	}
	for _, raw := range []string{"limit=0", "limit=201", "limit=", "limit=abc", "limit=1.5", "limit=-1", "limit=Infinity", "limit=1_0",
		"limit=0x", "limit=1&limit=2", "limit=%zz", "limit=%", "limit=%2", "limit=%20", "limit=NaN", "limit=1e", "limit=--1", "limit=0x1.8"} {
		if _, ok := q(t, raw); ok {
			t.Errorf("%q rad etilishi kerak", raw)
		}
	}
}

func TestParseQueryFields(t *testing.T) {
	const id = "7d5f3b7e-0f64-4d5f-8a3c-1c2b3a4d5e6f"
	if got, ok := q(t, "siteId="+id+"&actorUserId="+id+"&action=power.*,enrollment.create&before=abc&ignored=1"); !ok ||
		*got.siteID != id || *got.actorUserID != id || got.action != "power.*,enrollment.create" || got.before != "abc" {
		t.Fatalf("%+v %v", got, ok)
	}
	for _, raw := range []string{"siteId=x", "siteId=", "actorUserId=nope", "action=", "action=power", "action=power.*,", "action=Power.x",
		"action=a.b%0A", "action=a.*.b", "siteId=" + id + "&siteId=" + id, "before=" + repeat("x", 201)} {
		if _, ok := q(t, raw); ok {
			t.Errorf("%q rad etilishi kerak", raw)
		}
	}
	// before: zod 4 uzunlikni kod nuqtalarida sanaydi (200 gacha); bo‘sh qiymat cursor emas.
	if _, ok := q(t, "before="+repeat("x", 200)); !ok {
		t.Error("200 belgi ruxsat")
	}
	if got, ok := q(t, "before="); !ok || got.before != "" {
		t.Error("bo‘sh before")
	}
	if _, ok := q(t, "before="+url.QueryEscape(repeat("😀", 200))); !ok {
		t.Error("200 ta astral belgi 200 kod nuqtasi")
	}
	if _, ok := q(t, "before="+url.QueryEscape(repeat("😀", 201))); ok {
		t.Error("201 ta astral belgi rad etilishi kerak")
	}
}

func repeat(s string, n int) string {
	out := ""
	for range n {
		out += s
	}
	return out
}

func enc(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }

func TestDecodeCursor(t *testing.T) {
	const id = "7d5f3b7e-0f64-4d5f-8a3c-1c2b3a4d5e6f"
	at := "2026-12-21 08:00:00.123456+00"
	if c, ok := decodeCursor(enc(`["` + at + `","` + id + `"]`)); !ok || c.at != at || c.id != id {
		t.Fatalf("%+v %v", c, ok)
	}
	// Qo‘shimcha elementlar va katta harfli UUID (Nest regex’i faqat kichik harf).
	if _, ok := decodeCursor(enc(`["` + at + `","` + id + `",1]`)); !ok {
		t.Error("ortiqcha element e’tiborga olinmaydi")
	}
	for _, bad := range []string{"", "garbage", enc(`{}`), enc(`null`), enc(`["x","` + id + `"]`), enc(`["` + at + `"]`),
		enc(`["` + at + `",1]`), enc(`["` + at + `","7D5F3B7E-0F64-4D5F-8A3C-1C2B3A4D5E6F"]`), enc(`"ab"`), enc(`["` + at + `","` + id + `\n"]`)} {
		if _, ok := decodeCursor(bad); ok {
			t.Errorf("%q rad etilishi kerak", bad)
		}
	}
}
