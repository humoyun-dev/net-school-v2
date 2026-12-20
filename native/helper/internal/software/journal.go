package software

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"

	"github.com/humoyun-dev/net-school/native/helper/internal/atomicfile"
)

// keep jurnaldagi oxirgi amallar soni: hub yakunlangan target'ni qayta yubormaydi.
const keep = 100

type Entry struct {
	ID       string `json:"id"`
	Result   Result `json:"result"`
	Reported bool   `json:"reported"`
}

// Journal bajarilgan amallar: natija yozilgach amal qayta bajarilmaydi va hub qabul qilguncha yuboriladi.
// Bir vaqtda faqat bitta goroutine ishlatadi.
type Journal struct {
	path    string
	entries []Entry
}

// OpenJournal yo'q fayl — bo'sh jurnal; buzilgan fayl ham (amal qayta bajarilishi MSI uchun xavfsiz).
func OpenJournal(path string) (*Journal, error) {
	j := &Journal{path: path}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return j, nil
	}
	if err != nil {
		return nil, fmt.Errorf("dastur jurnali o'qilmadi: %w", err)
	}
	if json.Unmarshal(raw, &j.entries) != nil {
		j.entries = nil
	}
	return j, nil
}

func (j *Journal) index(id string) int {
	return slices.IndexFunc(j.entries, func(e Entry) bool { return e.ID == id })
}

func (j *Journal) Done(id string) bool { return j.index(id) >= 0 }

func (j *Journal) Unreported() []Entry {
	var out []Entry
	for _, e := range j.entries {
		if !e.Reported {
			out = append(out, e)
		}
	}
	return out
}

func (j *Journal) Add(id string, r Result) error {
	entries := append(slices.Clone(j.entries), Entry{ID: id, Result: r})
	if len(entries) > keep {
		entries = entries[len(entries)-keep:]
	}
	return j.save(entries)
}

func (j *Journal) MarkReported(id string) error {
	entries := slices.Clone(j.entries)
	if i := j.index(id); i >= 0 {
		entries[i].Reported = true
	}
	return j.save(entries)
}

func (j *Journal) save(entries []Entry) error {
	raw, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	if err := atomicfile.Write(j.path, raw); err != nil {
		return fmt.Errorf("dastur jurnali yozilmadi: %w", err)
	}
	j.entries = entries
	return nil
}
