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
