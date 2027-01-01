//go:build windows

package extensions

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

func privateDirectory(info os.FileInfo) bool {
	// The trusted preview adapter must supply a user-private parent ACL.
	// Windows permission bits do not verify discretionary ACL ownership.
	return info.IsDir() && info.Mode()&os.ModeSymlink == 0
}
func sourceOpenFlags() int { return os.O_RDONLY }
func singleLink(f *os.File) error {
	var info syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info); err != nil {
		return err
	}
	if info.NumberOfLinks != 1 {
		return ErrUnsafePackage
	}
	return nil
}

// The staged files and record are flushed. Go does not provide Unix-style
// directory fsync on Windows, so directory-entry power-loss durability is not
// claimed.
func syncDirectory(_ *os.Root, _ string) error { return nil }

var inventoryLockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockInventoryFile(f *os.File) (bool, error) {
	var overlapped syscall.Overlapped
	ok, _, err := inventoryLockFileEx.Call(f.Fd(), 3, 0, 1, 0, uintptr(unsafe.Pointer(&overlapped)))
	if ok != 0 {
		return true, nil
	}
	if errors.Is(err, syscall.Errno(33)) {
		return false, nil
	}
	return false, err
}
