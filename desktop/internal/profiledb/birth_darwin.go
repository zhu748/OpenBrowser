//go:build darwin

package profiledb

import (
	"os"
	"syscall"
)

func fileBirth(_ *os.File, i os.FileInfo) directoryBirth {
	st, ok := i.Sys().(*syscall.Stat_t)
	if !ok || st.Birthtimespec.Sec == 0 && st.Birthtimespec.Nsec == 0 {
		return directoryBirth{}
	}
	return directoryBirth{seconds: st.Birthtimespec.Sec, nanos: st.Birthtimespec.Nsec, valid: true}
}
