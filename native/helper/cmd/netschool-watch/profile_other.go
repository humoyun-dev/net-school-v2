//go:build !windows

package main

import "os"

func isReparse(info os.FileInfo) bool { return info.Mode()&os.ModeSymlink != 0 }

// Ajratilgan test profilni o'zi beradi. Oddiy ishga tushirish faqat Windows uchun.
func fixedProfile() (*os.Root, error) { return nil, errProfile }
