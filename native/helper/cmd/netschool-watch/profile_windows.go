package main

import (
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func isReparse(info os.FileInfo) bool {
	attrs := info.Sys().(*syscall.Win32FileAttributeData)
	return attrs.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func fixedProfile() (*os.Root, error) {
	var elevated, size uint32
	err := windows.GetTokenInformation(windows.GetCurrentProcessToken(), windows.TokenElevation, (*byte)(unsafe.Pointer(&elevated)), 4, &size)
	if err != nil || size != 4 || elevated != 0 {
		return nil, errProfile
	}
	data, err := windows.KnownFolderPath(windows.FOLDERID_ProgramData, 0)
	if err != nil {
		return nil, errProfile
	}
	root, err := os.OpenRoot(data)
	if err != nil {
		return nil, errProfile
	}
	defer root.Close()
	school, err := openChildDir(root, "NetSchool")
	if err != nil {
		return nil, err
	}
	defer school.Close()
	return openChildDir(school, "companion")
}
