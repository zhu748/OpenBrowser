//go:build windows

package profilebackup

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
	"unsafe"
)

var k32 = syscall.NewLazyDLL("kernel32.dll")
var lockFileEx = k32.NewProc("LockFileEx")
var diskFree = k32.NewProc("GetDiskFreeSpaceExW")

func lock(f *os.File) error {
	var ov syscall.Overlapped
	ok, _, e := lockFileEx.Call(f.Fd(), 3, 0, 1, 0, uintptr(unsafe.Pointer(&ov)))
	if ok != 0 {
		return nil
	}
	return e
}
func openRegular(root *os.Root, name string) (*os.File, error) { return root.Open(name) }
func openStoreLock(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_CREATE|os.O_RDWR, 0600)
}

// Mode bits do not represent ACLs on Windows. Directory sync is not exposed
// by portable Go; this package claims Windows file flush, not power-loss durability.
func syncDir(*os.Root, string) error       { return nil }
func privateDirectory(fi fs.FileInfo) bool { return fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 }
func noExtraLinks(f *os.File) bool {
	var info syscall.ByHandleFileInformation
	return syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info) == nil && info.NumberOfLinks == 1 && info.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}
func freeBytes(path string) (int64, error) {
	p, e := syscall.UTF16PtrFromString(path)
	if e != nil {
		return 0, e
	}
	var free uint64
	ok, _, err := diskFree.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&free)), 0, 0)
	if ok == 0 {
		return 0, errors.Join(errors.New("cannot query destination free space"), err)
	}
	if free > 1<<63-1 {
		return 1<<63 - 1, nil
	}
	return int64(free), nil
}

func sameFilesystem(_, b fs.FileInfo) bool {
	v, ok := b.Sys().(*syscall.Win32FileAttributeData)
	return ok && v.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}
