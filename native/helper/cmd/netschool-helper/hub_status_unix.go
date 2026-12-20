//go:build linux || darwin

package main

import (
	"fmt"
	"io"
	"runtime"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hubstatus"
	"github.com/humoyun-dev/net-school/native/helper/internal/install"
	"github.com/humoyun-dev/net-school/native/helper/internal/layout"
)

func init() { commands["hub-status"] = runHubStatus }

func runHubStatus(args []string, stdout, stderr io.Writer) int {
	return hubStatusWith(args, stdout, stderr, hubstatus.Read)
}

// Oddiy foydalanuvchi faqat daemon yozgan ochiq holatni o'qiydi; yo'l argument yoki muhitdan olinmaydi.
func hubStatusWith(args []string, stdout, stderr io.Writer, read func(string, func() time.Time) (hubstatus.State, error)) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: netschool-helper hub-status")
		return install.ExitUsage
	}
	state := hubstatus.State("unknown")
	if p, err := layout.ForOS(runtime.GOOS); err == nil {
		if current, err := read(p.DataRoot, time.Now); err == nil {
			state = current
		}
	}
	if _, err := fmt.Fprintln(stdout, state); err != nil {
		return install.ExitFailed
	}
	return install.ExitOK
}
