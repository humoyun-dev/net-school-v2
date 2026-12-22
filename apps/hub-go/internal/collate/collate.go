// Package collate JS `a.localeCompare(b)` (ICU ildiz tartibi, standart ichki tartib) ning Go ko‘rinishi. ASCII (kompyuter
// nomlari) o‘z jadvali bilan — Node bilan aynan; boshqa belgili satrlar (masalan kirill lokal hisob nomlari) CLDR ildiz
// tartibi (golang.org/x/text/collate) bilan.
//
// shortcut: x/text eski CLDR jadvali — Node ICU’dan ayrim harflarda farq qiladi (masalan «ў» alohida harf sanaladi); faqat
// teng sonli hisob nomlarining tartibiga ta’sir qiladi. Kerak bo‘lsa jadval yangilanadi.
package collate

import (
	"sync"
	"unicode/utf8"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

// order `Array.from(printable ASCII).sort((a, b) => a.localeCompare(b))` natijasi (Node 24, ICU 78): bo‘shliq, tinish
// belgilari, belgilar, raqamlar, so‘ng harflar (kichik harf katta harfdan oldin).
const order = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ"

var (
	primary [128]int // harf katta-kichikligi qo‘shilgan ASCII belgi uchun birlamchi vazn
	upper   [128]bool
)

func init() {
	for i, c := range order {
		w := i
		if c >= 'A' && c <= 'Z' {
			w = i - 1 // katta harf kichigi bilan bir xil birlamchi vazn
			upper[c] = true
		}
		primary[c] = w + 1
	}
}

func weight(r rune) int {
	return primary[r] // boshqaruv belgilari (0) significant’da tashlanadi
}

// Compare a < b bo‘lsa −1, a > b bo‘lsa 1, teng bo‘lsa 0. Avval birlamchi (katta-kichiksiz) tartib, tenglikda kichik harf oldin.
func Compare(a, b string) int {
	if !ascii(a) || !ascii(b) {
		c := root.Get().(*collate.Collator) // Collator parallel ishlatilmaydi
		defer root.Put(c)
		return c.CompareString(a, b)
	}
	ra, rb := significant(a), significant(b)
	for i := 0; i < len(ra) && i < len(rb); i++ {
		if wa, wb := weight(ra[i]), weight(rb[i]); wa != wb {
			if wa < wb {
				return -1
			}
			return 1
		}
	}
	if len(ra) != len(rb) {
		if len(ra) < len(rb) {
			return -1
		}
		return 1
	}
	for i := range ra {
		ua, ub := upper[ra[i]], upper[rb[i]]
		if ua != ub {
			if ub {
				return -1
			}
			return 1
		}
	}
	return 0
}

func significant(s string) []rune {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		if primary[r] != 0 {
			out = append(out, r)
		}
	}
	return out
}

var root = sync.Pool{New: func() any { return collate.New(language.Und) }}

func ascii(s string) bool {
	for i := range len(s) {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}
