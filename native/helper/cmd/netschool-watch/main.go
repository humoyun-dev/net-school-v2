package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
)

const (
	pollInterval = 5 * time.Second
	requestLimit = 3 * time.Second
	maxHello     = 16 << 10
)

var errStopped = errors.New("tomosha tugadi")

type hello struct {
	Origin string `json:"origin"`
	URL    string `json:"url"`
	Room   string `json:"room"`
	Role   string `json:"role"`
	Token  string `json:"token"`
	FPS    int    `json:"fps"`
}

func main() {
	if len(os.Args) != 1 {
		os.Exit(2)
	}
	os.Exit(runPiped(os.Stdin, os.Stdout, fixedProfile))
}

func isPipe(f *os.File) bool {
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeNamedPipe != 0
}

// Stdin faqat ota jarayonning hayot belgisi. Hatto stdout to'lib qolsa ham EOF jarayonni tugatadi.
func runPiped(in, out *os.File, openProfile func() (*os.Root, error)) int {
	if !isPipe(in) || !isPipe(out) {
		return 2
	}
	// HTTP transportining kutilmagan server javobi haqidagi diagnostikasi ham jurnalga chiqmasin.
	log.SetOutput(io.Discard)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	parent := make(chan bool, 1)
	go func() {
		var b [1]byte
		n, err := in.Read(b[:])
		parent <- n == 0 && err == io.EOF
	}()
	done := make(chan struct{})
	go func() {
		defer close(done)
		root, err := openProfile()
		if err == nil {
			defer root.Close()
			_ = watch(ctx, root, out, pollInterval, requestLimit)
		}
	}()
	select {
	case eof := <-parent:
		if eof {
			return 0
		}
	case <-done:
	}
	return 1
}

func watch(ctx context.Context, root *os.Root, out io.Writer, interval, limit time.Duration) error {
	origin, client, err := loadProfile(root)
	if err != nil {
		return err
	}
	defer client.Close()
	status := func() (hub.WatchStatus, error) {
		bounded, cancel := context.WithTimeout(ctx, limit)
		defer cancel()
		return client.Status(bounded)
	}
	initial, err := status()
	if err != nil {
		return err
	}
	bounded, cancel := context.WithTimeout(ctx, limit)
	grant, err := client.Grant(bounded, initial.ShowID)
	cancel()
	if err != nil {
		return err
	}
	payload, err := json.Marshal(hello{Origin: origin, URL: grant.URL, Room: initial.ShowID, Role: grant.Role, Token: grant.Token, FPS: 15})
	if err != nil || len(payload) > maxHello {
		return errStopped
	}
	stillActive := func() bool {
		current, err := status()
		return err == nil && current == initial
	}
	if !stillActive() {
		return errStopped
	}
	if err := writeFrame(ctx, out, payload, limit); err != nil {
		return err
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if !stillActive() {
				return errStopped
			}
			if err := writeFrame(ctx, out, []byte("active"), limit); err != nil {
				return err
			}
		}
	}
}

// Windows sinxron quvuri yozishda to'xtab qolishi mumkin. Muddat o'tsa, jarayon chiqib tutqichni yopadi.
func writeFrame(ctx context.Context, out io.Writer, payload []byte, limit time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	frame := make([]byte, 4+len(payload))
	binary.BigEndian.PutUint32(frame, uint32(len(payload)))
	copy(frame[4:], payload)
	done := make(chan error, 1)
	go func() {
		n, err := out.Write(frame)
		if err == nil && n != len(frame) {
			err = io.ErrShortWrite
		}
		done <- err
	}()
	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return errStopped
	case err := <-done:
		return err
	}
}
