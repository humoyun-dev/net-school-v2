// Package receive qabul qilingan tanani diskka oqim bilan yozadi (apps/api/src/common/receive-file.ts).
package receive

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
)

// Result yozilgan fayl haqida: Size butun tana hajmi (chegaradan oshsa ham), SHA256 yozilgan baytlarniki, Head tananing
// birinchi headBytes baytigacha.
type Result struct {
	Size     int64
	SHA256   string
	Head     []byte
	TooLarge bool
}

const chunk = 256 << 10

// syncFile sinovda almashtiriladi: fsync natijasini boshqa yo‘l bilan kuzatib bo‘lmaydi.
var syncFile = (*os.File).Sync

// File tanani yangi faylga (O_EXCL) yozadi va shu paytda hash’laydi; butun fayl xotiraga olinmaydi (xotira chunk bilan cheklangan).
// Chegaradan oshsa TooLarge: tana oxirigacha o‘qiladi (mijoz javobni olsin), lekin diskka yozilmaydi. Yozish xatosi (disk to‘la,
// huquq yo‘q) so‘rovning xatosi bo‘ladi. Chaqiruvchi faylni har holda o‘chiradi yoki joyiga ko‘chiradi.
func File(body io.Reader, path string, maxBytes int64, headBytes int) (Result, error) {
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return Result{}, err
	}
	hash := sha256.New()
	var res Result
	buf := make([]byte, chunk)
	var failure error
	for {
		n, readErr := body.Read(buf)
		if n > 0 {
			data := buf[:n]
			if need := headBytes - len(res.Head); need > 0 {
				res.Head = append(res.Head, data[:min(need, n)]...)
			}
			res.Size += int64(n)
			res.TooLarge = res.TooLarge || res.Size > maxBytes
			if !res.TooLarge {
				hash.Write(data)
				if _, err := out.Write(data); err != nil {
					failure = err
					break
				}
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				failure = readErr
			}
			break
		}
	}
	// Chaqiruvchi shundan keyin bazaga `ready` yozadi: elektr o‘chsa qator bor, fayl esa bo‘sh qolmasin.
	if failure == nil {
		failure = syncFile(out)
	}
	if err := out.Close(); failure == nil {
		failure = err
	}
	if failure != nil {
		return Result{}, failure
	}
	res.SHA256 = hex.EncodeToString(hash.Sum(nil))
	return res, nil
}
