//go:build windows

package profiledb

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var kernel32 = syscall.NewLazyDLL("kernel32.dll")
var lockFileEx = kernel32.NewProc("LockFileEx")
var moveFileEx = kernel32.NewProc("MoveFileExW")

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
func extendedWindowsPath(name string) string {
	if strings.HasPrefix(name, `\\?\`) {
		return name
	}
	if strings.HasPrefix(name, `\\`) {
		return `\\?\UNC\` + name[2:]
	}
	return `\\?\` + name
}
func replaceState(s *Store, stage string) error {
	// Same-directory write-through replacement, without permission to
	// copy across volumes (which would expose partial state).
	from, e := syscall.UTF16PtrFromString(extendedWindowsPath(filepath.Join(s.dir, stage)))
	if e != nil {
		return e
	}
	to, e := syscall.UTF16PtrFromString(extendedWindowsPath(filepath.Join(s.dir, stateName)))
	if e != nil {
		return e
	}
	ok, _, e := moveFileEx.Call(uintptr(unsafe.Pointer(from)), uintptr(unsafe.Pointer(to)), 0x1|0x8)
	if ok == 0 {
		return e
	}
	return nil
}

// Windows lacks portable directory fsync; the file itself has been synced
// before replacement and MoveFileExW uses MOVEFILE_WRITE_THROUGH.
func syncDir(*os.Root, string) error { return nil }
