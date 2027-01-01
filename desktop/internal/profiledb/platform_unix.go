//go:build linux || darwin

package profiledb

import (
	"errors"
	"os"
	"syscall"
)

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
func replaceState(s *Store, stage string) error { return s.root.Rename(stage, stateName) }
func syncDir(r *os.Root, name string) error {
	f, e := r.Open(name)
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}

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
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) {
	return r.OpenFile(name, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
func singleLink(_ *os.File, i os.FileInfo) bool {
	st, ok := i.Sys().(*syscall.Stat_t)
	return ok && st.Nlink == 1
}
