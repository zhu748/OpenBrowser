//go:build linux || darwin

package main

import (
	"os"
	"syscall"
)

func privatePreviewDirectory(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid() && info.Mode().Perm()&0022 == 0
}
