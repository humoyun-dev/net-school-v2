package hubstatus

import (
	"unsafe"

	"golang.org/x/sys/unix"
)

// macOS kengaytirilgan ACL orqali mode'dan tashqari yozish huquqini ham bera oladi.
// fgetattrlist ochiq fd'ni tekshiradi: ACL yo'q bo'lsa faqat uzunlik va bo'sh attrreference qaytadi.
func checkACL(fd int) error {
	attr := unix.Attrlist{Bitmapcount: unix.ATTR_BIT_MAP_COUNT, Commonattr: unix.ATTR_CMN_EXTENDED_SECURITY}
	var reply struct {
		Length, Offset, DataLength uint32
	}
	_, _, errno := unix.Syscall6(unix.SYS_FGETATTRLIST, uintptr(fd), uintptr(unsafe.Pointer(&attr)),
		uintptr(unsafe.Pointer(&reply)), unsafe.Sizeof(reply), unix.FSOPT_REPORT_FULLSIZE, 0)
	if errno != 0 {
		return errno
	}
	if reply.Length != uint32(unsafe.Sizeof(reply)) || reply.DataLength != 0 {
		return errInvalid
	}
	return nil
}
