//go:build linux || darwin

package accounts

import (
	"errors"
	"os"
	"syscall"
)

func owned(i os.FileInfo, private bool) bool {
	st, ok := i.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Geteuid()) {
		return false
	}
	if private {
		return i.Mode().Perm()&0077 == 0
	}
	return i.Mode().Perm()&0022 == 0
}
func singleLink(_ *os.File, i os.FileInfo) bool {
	st, ok := i.Sys().(*syscall.Stat_t)
	return ok && st.Nlink == 1
}
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) {
	return r.OpenFile(name, flags|syscall.O_NONBLOCK, 0)
}
func lockFile(f *os.File, fresh bool) error {
	flags := syscall.LOCK_EX
	if !fresh {
		flags |= syscall.LOCK_NB
	}
	for {
		e := syscall.Flock(int(f.Fd()), flags)
		switch {
		case errors.Is(e, syscall.EINTR):
			continue
		case errors.Is(e, syscall.EAGAIN) || errors.Is(e, syscall.EWOULDBLOCK):
			return ErrLocked
		default:
			return e
		}
	}
}
func syncRoot(r *os.Root) error {
	f, e := r.Open(".")
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}
func retrySharing(op func() error) error { return op() }
