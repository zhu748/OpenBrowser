//go:build windows

package proxies

import (
	"errors"
	"os"
	"syscall"
	"time"
	"unsafe"
)

// ACL isolation is inherited from the trusted, per-user preview parent.
func owned(i os.FileInfo, _ bool) bool {
	st, ok := i.Sys().(*syscall.Win32FileAttributeData)
	return ok && st.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) {
	return r.OpenFile(name, flags, 0)
}
func singleLink(f *os.File, _ os.FileInfo) bool {
	var info syscall.ByHandleFileInformation
	return syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info) == nil && info.NumberOfLinks == 1 && info.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}

var lockEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockFile(f *os.File, initializing bool) error {
	flags := uintptr(2) // LOCKFILE_EXCLUSIVE_LOCK
	if !initializing {
		flags |= 1
	} // LOCKFILE_FAIL_IMMEDIATELY
	var ov syscall.Overlapped
	ok, _, e := lockEx.Call(f.Fd(), flags, 0, 1, 0, uintptr(unsafe.Pointer(&ov)))
	if ok != 0 {
		return nil
	}
	if e == syscall.Errno(33) {
		return ErrLocked
	} // ERROR_LOCK_VIOLATION
	return e
}

// The stage was flushed before the native root-relative replacement. Windows
// has no portable directory fsync; do not claim power-loss durability there.
func syncRoot(*os.Root) error { return nil }

// Windows can briefly deny a file open or atomic rename while another
// process holds an incompatible sharing mode. Retry only the precise sharing
// violation, bounded to keep callers responsive. Never retry other errors
// (e.g. access denied), and never delete the destination to work around one.
func retrySharing(op func() error) error {
	deadline := time.Now().Add(time.Second)
	for {
		e := op()
		if !errors.Is(e, syscall.Errno(32)) || !time.Now().Before(deadline) {
			return e
		}
		time.Sleep(10 * time.Millisecond)
	}
}
