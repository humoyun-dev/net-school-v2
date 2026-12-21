// Package collate JS `a.localeCompare(b)` (ICU ildiz tartibi, standart ichki tartib) ning ASCII uchun Go ko‘rinishi.
// Go standart kutubxonasida ICU yo‘q; yozuvlar ro‘yxati kompyuter nomlari (ASCII) bo‘yicha tartiblanadi.
//
// shortcut: ASCII dan tashqari belgilar kod nuqtasi bo‘yicha harflardan keyin tartiblanadi (ICU unikod tartibi va urg‘u
// darajalari takrorlanmaydi); kompyuter nomlarida deyarli uchramaydi. Kerak bo‘lsa golang.org/x/text/collate ulanadi.
package collate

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
	if r < 128 && primary[r] != 0 {
		return primary[r]
	}
	if r < 128 {
		return 0 // boshqaruv belgilari e’tiborga olinmaydi
	}
	return len(order) + 1 + int(r)
}

// Compare a < b bo‘lsa −1, a > b bo‘lsa 1, teng bo‘lsa 0. Avval birlamchi (katta-kichiksiz) tartib, tenglikda kichik harf oldin.
func Compare(a, b string) int {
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
		ua, ub := ra[i] < 128 && upper[ra[i]], rb[i] < 128 && upper[rb[i]]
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
		if r >= 128 || primary[r] != 0 {
			out = append(out, r)
		}
	}
	return out
}
