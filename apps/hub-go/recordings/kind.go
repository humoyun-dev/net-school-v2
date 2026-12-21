package recordings

import "bytes"

// MediaKind segmentning konteyner turi (sarlavha baytlaridan).
type MediaKind struct{ MIME, Extension string }

var (
	// WebM (Matroska/EBML): `1A 45 DF A3`.
	WebM = MediaKind{"video/webm", "webm"}
	// MP4 (ISO-BMFF): 4–8 baytda `ftyp` (H.264, .NET yozuvchisi).
	MP4 = MediaKind{"video/mp4", "mp4"}
)

// Kind ISO-BMFF `ftyp` → video/mp4, EBML → video/webm. Noma’lum sarlavha Nest’dagi kabi webm hisoblanadi (yuklashda tur rad etilmaydi).
func Kind(head []byte) MediaKind {
	if len(head) >= 8 && bytes.Equal(head[4:8], []byte("ftyp")) {
		return MP4
	}
	return WebM
}
