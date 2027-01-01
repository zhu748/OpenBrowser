//go:build linux || darwin

package workspacecatalog

import (
	"errors"
	"os"
	"syscall"
)

func localPath(_ string) bool { return true }
func safeDirectory(root *os.Root, i os.FileInfo, private bool) bool {
	f, e := root.Open(".")
	if e != nil {
		return false
	}
	defer f.Close()
	actual, e := f.Stat()
	if e != nil || !actual.IsDir() || !os.SameFile(i, actual) {
		return false
	}
	st, ok := actual.Sys().(*syscall.Stat_t)
	mask := os.FileMode(0022)
	if private {
		mask = 0077
	}
	return ok && st.Uid == uint32(os.Geteuid()) && actual.Mode().Perm()&mask == 0
}
func safeFile(f *os.File, i os.FileInfo, root *os.Root, parent os.FileInfo) bool {
	actual, e := f.Stat()
	if e != nil || !actual.Mode().IsRegular() || !os.SameFile(i, actual) || actual.Mode().Perm()&0077 != 0 {
		return false
	}
	st, ok := actual.Sys().(*syscall.Stat_t)
	d, e := root.Stat(".")
	if e != nil || !os.SameFile(d, parent) {
		return false
	}
	ds, dok := d.Sys().(*syscall.Stat_t)
	return ok && dok && st.Uid == uint32(os.Geteuid()) && st.Nlink == 1 && st.Dev == ds.Dev
}
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) {
	return r.OpenFile(name, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
func lockExclusive(f *os.File) (bool, error) {
	for {
		e := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if errors.Is(e, syscall.EINTR) {
			continue
		}
		if errors.Is(e, syscall.EWOULDBLOCK) || errors.Is(e, syscall.EAGAIN) {
			return false, nil
		}
		return e == nil, e
	}
}
func syncRoot(root *os.Root) error {
	f, e := root.Open(".")
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}
