// Package atomicfile xizmat holatini yarim yozilgan fayl ko'rinmaydigan qilib saqlaydi.
package atomicfile

import (
	"os"
	"path/filepath"
)

// Write fayl mazmuni va katalogdagi yangi nomini diskka chiqaradi.
func Write(path string, data []byte) error {
	if err := Publish(path, data); err != nil {
		return err
	}
	return SyncParent(path)
}

// Publish fayl mazmunini diskka chiqarib, nomini almashtiradi. Shu paytdan o'quvchi uni ko'ra oladi.
func Publish(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".netschool-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return replace(f.Name(), path)
}
