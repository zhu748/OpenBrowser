//go:build darwin || linux

package templates

import (
	"errors"
	"os"
	"syscall"
)

func trustedParent(i os.FileInfo) bool {
	st, ok := i.Sys().(*syscall.Stat_t)
	return i.IsDir() && ok && st.Uid == uint32(os.Geteuid()) && i.Mode().Perm()&0022 == 0
}
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) {
	return r.OpenFile(name, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
func privateOwner(i os.FileInfo) bool {
	st, ok := i.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Geteuid()) && i.Mode().Perm()&0077 == 0
}
func singleLink(_ *os.File, i os.FileInfo) bool {
	st, ok := i.Sys().(*syscall.Stat_t)
	return ok && st.Nlink == 1
}
func lockFile(f *os.File, initializing bool) error {
	flags := syscall.LOCK_EX
	if !initializing {
		flags |= syscall.LOCK_NB
	}
	for {
		e := syscall.Flock(int(f.Fd()), flags)
		switch {
		case errors.Is(e, syscall.EINTR):
			continue
		case errors.Is(e, syscall.EWOULDBLOCK), errors.Is(e, syscall.EAGAIN):
			return ErrLocked
		}
		return e
	}
}
func syncRoot(r *os.Root) error {
	d, e := r.Open(".")
	if e != nil {
		return e
	}
	defer d.Close()
	return d.Sync()
}

func retrySharing(op func() error) error { return op() }
