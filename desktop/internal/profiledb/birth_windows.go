//go:build windows

package profiledb

import (
	"os"
	"syscall"
)

func fileBirth(_ *os.File, i os.FileInfo) directoryBirth {
	st, ok := i.Sys().(*syscall.Win32FileAttributeData)
	if !ok || st.CreationTime.HighDateTime == 0 && st.CreationTime.LowDateTime == 0 {
		return directoryBirth{}
	}
	n := st.CreationTime.Nanoseconds()
	return directoryBirth{seconds: n / 1e9, nanos: n % 1e9, valid: true}
}
