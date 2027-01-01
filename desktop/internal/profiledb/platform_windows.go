//go:build windows

package profiledb

import (
	"os"
	"syscall"
	"unsafe"
)

var kernel32 = syscall.NewLazyDLL("kernel32.dll")
var lockFileEx = kernel32.NewProc("LockFileEx")

func lockExclusive(f *os.File) (bool, error) {
	var ov syscall.Overlapped
	ok, _, e := lockFileEx.Call(f.Fd(), 3, 0, 1, 0, uintptr(unsafe.Pointer(&ov)))
	if ok != 0 {
		return true, nil
	}
	if e == syscall.Errno(33) {
		return false, nil
	}
	return false, e
}

// Root-relative native rename cannot be redirected into a substituted
// visible path. Stage file is synced; Windows has no portable directory fsync
// and this code does not claim power-loss durability of the rename itself.
func replaceState(s *Store, stage string) error { return s.root.Rename(stage, stateName) }
func syncDir(*os.Root, string) error            { return nil }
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
