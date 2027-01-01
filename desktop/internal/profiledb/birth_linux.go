//go:build linux

package profiledb

import (
	"golang.org/x/sys/unix"
	"os"
)

func fileBirth(f *os.File, _ os.FileInfo) directoryBirth {
	var st unix.Statx_t
	if e := unix.Statx(int(f.Fd()), "", unix.AT_EMPTY_PATH, unix.STATX_BTIME, &st); e != nil || st.Mask&unix.STATX_BTIME == 0 {
		return directoryBirth{}
	}
	return directoryBirth{seconds: st.Btime.Sec, nanos: int64(st.Btime.Nsec), valid: true}
}
