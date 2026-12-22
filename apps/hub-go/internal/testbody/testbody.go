// Package testbody sekin va uziladigan so‘rov tanasi (yuklash sinovlari uchun).
package testbody

import (
	"bytes"
	"io"
	"time"
)

// Slow tanani bo‘laklab beradi, har bo‘lakdan oldin delay kutadi: jami davomiylik chunks*delay.
func Slow(data []byte, chunks int, delay time.Duration) io.Reader {
	return &slow{rest: bytes.NewReader(data), size: (len(data) + chunks - 1) / chunks, delay: delay}
}

type slow struct {
	rest  *bytes.Reader
	size  int
	delay time.Duration
}

func (s *slow) Read(p []byte) (int, error) {
	if s.rest.Len() == 0 {
		return 0, io.EOF
	}
	time.Sleep(s.delay)
	return s.rest.Read(p[:min(len(p), s.size)])
}

// Broken birinchi n baytdan keyin mijoz uzilishini (`unexpected EOF`) beradi.
func Broken(data []byte, n int) io.Reader {
	return io.MultiReader(bytes.NewReader(data[:n]), failing{})
}

type failing struct{}

func (failing) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }
