//go:build linux

package processes

import (
	"syscall"
	"unsafe"
)

// waitid(P_PID,WEXITED|WNOWAIT) waits for exit but leaves our zombie in
// place, reserving its group ID until the supervisor cleans up. Do not use
// this on macOS: Darwin's waitid can also report process-stop events.
func observeExit(pid int) error {
	var info [64]uint64 // aligned, sufficiently sized siginfo_t storage
	for {
		_, _, errno := syscall.Syscall6(syscall.SYS_WAITID, 1, uintptr(pid), uintptr(unsafe.Pointer(&info[0])), syscall.WEXITED|syscall.WNOWAIT, 0, 0)
		if errno == syscall.EINTR {
			continue
		}
		if errno != 0 {
			return errno
		}
		return nil
	}
}
