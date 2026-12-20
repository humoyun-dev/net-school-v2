//go:build linux || darwin

package install

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/humoyun-dev/net-school/native/helper/internal/hubstatus"
)

func clearHubStatus(dataRoot string) error {
	// Eski o'rnatmada bu fayl yo'q. Mavjud yozuvni faqat tekshirilgan katalog orqali o'chiramiz.
	if _, err := os.Lstat(filepath.Join(dataRoot, hubstatus.FileName)); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return hubstatus.Clear(dataRoot)
}
