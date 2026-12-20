//go:build !windows

package atomicfile

import (
	"os"
	"path/filepath"
)

func replace(from, to string) error { return os.Rename(from, to) }

// SyncParent rename natijasini diskka chiqaradi.
func SyncParent(path string) error {
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
