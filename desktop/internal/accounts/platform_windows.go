//go:build windows

package accounts

import (
	"errors"
	"os"
	"syscall"
	"time"
	"unsafe"
)

// The trusted per-user preview parent supplies the Windows ACL. Reject
// reparse points (including junctions/placeholders) rather than following.
func owned(i os.FileInfo, _ bool) bool {
	st, ok := i.Sys().(*syscall.Win32FileAttributeData)
	return ok && st.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}
func singleLink(f *os.File, _ os.FileInfo) bool {
	var st syscall.ByHandleFileInformation
	return syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &st) == nil && st.NumberOfLinks == 1
}
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) {
	return r.OpenFile(name, flags, 0)
}

var lockEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockFile(f *os.File, fresh bool) error {
	flags := uintptr(2)
	if !fresh {
		flags |= 1
	}
	var ov syscall.Overlapped
	ok, _, e := lockEx.Call(f.Fd(), flags, 0, 1, 0, uintptr(unsafe.Pointer(&ov)))
	if ok != 0 {
		return nil
	}
	if e == syscall.Errno(33) {
		return ErrLocked
	}
	return e
}

// The stage is file-synced before native root-relative replacement. There is
// no portable directory fsync on Windows; real power-loss behavior unverified.
func syncRoot(*os.Root) error { return nil }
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
