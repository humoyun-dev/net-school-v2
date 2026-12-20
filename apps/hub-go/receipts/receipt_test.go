package receipts

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

func TestParseReceipt(t *testing.T) {
	for body, want := range map[string]Input{
		`{"status":"acknowledged"}`:                          {Status: "acknowledged"},
		` {"status":"succeeded"} `:                           {Status: "succeeded"},
		`{"reason":"unsupported","status":"failed"}`:         {"failed", "unsupported"},
		`{"status":"failed","reason":"permission_required"}`: {"failed", "permission_required"},
		`{"status":"failed","reason":"error"}`:               {"failed", "error"},
		// Nest JSON.parse dan keyin sxemani tekshiradi: takrorlangan maydonning oxirgi qiymati qoladi.
		`{"status":0,"status":"succeeded"}`: {Status: "succeeded"},
	} {
		if got, err := Parse([]byte(body)); err != nil || got != want {
			t.Errorf("%s: %v, %v", body, got, err)
		}
	}
	for _, body := range []string{
		"", "{", "null", "[]", `"failed"`, "{}", `{"Status":"succeeded"}`, `{"status":null}`,
		`{"status":1}`, `{"status":"sent"}`, `{"status":"succeeded","reason":null}`,
		`{"status":"acknowledged","reason":""}`, `{"status":"failed"}`, `{"status":"failed","reason":null}`,
		`{"status":"failed","reason":"expired"}`, `{"status":"failed","reason":true}`, `{"status":"failed","REASON":"error"}`,
		`{"status":"acknowledged","extra":true}`, `{"status":"failed","reason":"error","extra":1}`, `{"status":"succeeded"}{}`,
	} {
		if got, err := Parse([]byte(body)); err == nil || got != (Input{}) {
			t.Errorf("yaroqsiz tasdiq qabul qilindi: %s", body)
		}
	}
}

func TestReceiptTransitions(t *testing.T) {
	// Ustunlar: acknowledged, succeeded, failed. A — yozish, N — takror, X — ziddiyat.
	for current, want := range map[string]string{
		"pending": "AAA", "sent": "AAA", "acknowledged": "NAA", "succeeded": "XNX",
		"failed": "XXN", "expired": "XXX", "cancelled": "XXX",
	} {
		for i, status := range []string{"acknowledged", "succeeded", "failed"} {
			t.Run(current+"/"+status, func(t *testing.T) {
				change, err := receiptChange(current, status)
				if want[i] == 'X' {
					if change {
						t.Fatal("terminal holat o'zgardi")
					}
					assertReceiptConflict(t, err, "Target is already "+current)
				} else if err != nil || change != (want[i] == 'A') {
					t.Fatalf("o'zgarish=%t, xato=%v", change, err)
				}
			})
		}
	}
}

func assertReceiptConflict(t *testing.T, err error, want string) {
	t.Helper()
	var conflict *ConflictError
	if err == nil || !errors.Is(err, ErrConflict) || !errors.As(fmt.Errorf("receipt: %w", err), &conflict) || conflict.Error() != want {
		t.Fatalf("ziddiyat: %v, kutilgan %q", err, want)
	}
}

func TestApplyValidation(t *testing.T) {
	for _, input := range []Input{{}, {"sent", ""}, {"failed", ""}, {"failed", "expired"}, {"succeeded", "error"}} {
		if err := Apply(context.Background(), nil, deviceauth.Device{}, "", input, time.Time{}); err != errInvalidReceipt {
			t.Fatalf("yaroqsiz tasdiq: %v", err)
		}
	}
	const id = "b418788b-98a2-42e4-9e59-8c7272fb7f92"
	device := deviceauth.Device{ID: id, OrganizationID: id, SiteID: id, KeyFingerprint: "fixture"}
	for _, command := range []string{"", "not-a-uuid", "b418788b98a242e49e598c7272fb7f92", "{" + id + "}"} {
		assertReceiptConflict(t, Apply(context.Background(), nil, device, command, Input{Status: "succeeded"}, time.Time{}), "Unknown command target")
	}
}
