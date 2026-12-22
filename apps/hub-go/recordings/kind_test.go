package recordings

import "testing"

func TestKind(t *testing.T) {
	for name, c := range map[string]struct {
		head []byte
		want MediaKind
	}{
		"mp4":      {[]byte{0, 0, 0, 0x20, 'f', 't', 'y', 'p', 'm', 'p', '4', '2'}, MP4},
		"webm":     {[]byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f}, WebM},
		"noma’lum": {[]byte("garbage-bytes"), WebM},
		"qisqa":    {[]byte{0, 0, 0}, WebM},
		"bo‘sh":    {nil, WebM},
	} {
		if got := Kind(c.head); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}
