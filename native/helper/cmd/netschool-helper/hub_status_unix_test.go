//go:build linux || darwin

package main

import (
	"bytes"
	"errors"
	"runtime"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hubstatus"
	"github.com/humoyun-dev/net-school/native/helper/internal/install"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
)

func TestHubStatusTokens(t *testing.T) {
	p, err := layout.ForOS(runtime.GOOS)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		state hubstatus.State
		err   error
		want  string
	}{
		{hubstatus.Online, nil, "online\n"},
		{hubstatus.ReportFailed, nil, "report_failed\n"},
		{hubstatus.ConfigUnavailable, nil, "config_unavailable\n"},
		{"", errors.New("holat o'qilmadi"), "unknown\n"},
	} {
		var out, stderr bytes.Buffer
		code := hubStatusWith(nil, &out, &stderr, func(root string, now func() time.Time) (hubstatus.State, error) {
			if root != p.DataRoot || now == nil || now().IsZero() {
				t.Fatalf("kutilmagan katalog yoki soat: %q", root)
			}
			return tc.state, tc.err
		})
		if code != install.ExitOK || out.String() != tc.want || stderr.Len() != 0 {
			t.Errorf("code=%d stdout=%q stderr=%q; kutilgan %q", code, &out, &stderr, tc.want)
		}
	}
}

func TestHubStatusTakesNoArguments(t *testing.T) {
	for _, args := range [][]string{{"hub-status", "extra"}, {"hub-status", "--path", t.TempDir()}} {
		var out, stderr bytes.Buffer
		if code := run(args, &out, &stderr); code != install.ExitUsage || out.Len() != 0 || stderr.String() != "usage: netschool-helper hub-status\n" {
			t.Errorf("%q: code=%d stdout=%q stderr=%q", args, code, &out, &stderr)
		}
	}
}
