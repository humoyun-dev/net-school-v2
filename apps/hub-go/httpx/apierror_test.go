package httpx

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
)

// Respond: APIError, access va idempotency xatolari Nest konvertiga, qolgani loglanib 500 internal bo‘ladi.
func TestRespond(t *testing.T) {
	var logs bytes.Buffer
	log.SetOutput(&logs)
	defer log.SetOutput(os.Stderr)
	for _, tc := range []struct {
		err    error
		status int
		want   string
	}{
		{&APIError{Code: "conflict", Message: "Busy", Reason: "lesson_active"}, 409, `"code":"conflict","message":"Busy","reason":"lesson_active"`},
		{fmt.Errorf("wrapped: %w", Validation), 400, `"code":"validation_failed","message":"Request is invalid"`},
		{Unauthenticated, 401, `"code":"unauthenticated"`},
		{RateLimited, 429, `"code":"rate_limited"`},
		{access.ErrDenied, 403, `"code":"scope_denied","message":"Not allowed"`},
		{access.ErrUnauthenticated, 401, `"code":"unauthenticated"`},
		{idempotency.ErrConflict, 409, `"code":"conflict","message":"` + idempotency.ConflictMessage + `"`},
		{errors.New("db exploded"), 500, `"code":"internal","message":"Internal error"`},
	} {
		w := httptest.NewRecorder()
		w.Header().Set(CorrelationHeader, "respond-test")
		Respond(&Ctx{W: w, R: httptest.NewRequest("GET", "/x", nil), CorrelationID: "respond-test"}, tc.err)
		if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.want) {
			t.Errorf("%v: HTTP %d %s", tc.err, w.Code, w.Body)
		}
	}
	if !strings.Contains(logs.String(), "[respond-test] GET /x: db exploded") || strings.Contains(logs.String(), "Busy") {
		t.Errorf("faqat kutilmagan xato loglanadi: %q", logs.String())
	}
}
