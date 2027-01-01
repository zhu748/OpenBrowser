//go:build windows

package kernels

import (
	"os"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func tryLock(f *os.File) (bool, error) {
	var ov syscall.Overlapped
	ok, _, e := lockFileEx.Call(f.Fd(), 3, 0, 1, 0, uintptr(unsafe.Pointer(&ov))) // exclusive, fail immediately
	if ok != 0 {
		return true, nil
	}
	if e == syscall.Errno(33) {
		return false, nil
	}
	return false, e
}
