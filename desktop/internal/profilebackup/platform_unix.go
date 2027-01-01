//go:build linux || darwin

package profilebackup

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
)

func lock(f *os.File) error {
	for {
		e := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if !errors.Is(e, syscall.EINTR) {
			return e
		}
	}
}
func openRegular(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
}
func openStoreLock(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_CREATE|os.O_RDWR|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0600)
}
func syncDir(root *os.Root, name string) error {
	f, e := root.Open(name)
	if e != nil {
		return e
	}
	return errors.Join(f.Sync(), f.Close())
}
func privateDirectory(fi fs.FileInfo) bool { return fi.IsDir() && fi.Mode().Perm()&0077 == 0 }
func noExtraLinks(f *os.File) bool {
	fi, e := f.Stat()
	if e != nil {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && st.Nlink == 1
}
func freeBytes(path string) (int64, error) {
	var s syscall.Statfs_t
	if e := syscall.Statfs(path, &s); e != nil {
		return 0, e
	}
	a, b := uint64(s.Bavail), uint64(s.Bsize)
	if b == 0 {
		return 0, errors.New("invalid filesystem block size")
	}
	if a > uint64(1<<63-1)/b {
		return 1<<63 - 1, nil
	}
	return int64(a * b), nil
}

func sameFilesystem(a, b fs.FileInfo) bool {
	aa, aok := a.Sys().(*syscall.Stat_t)
	bb, bok := b.Sys().(*syscall.Stat_t)
	return aok && bok && aa.Dev == bb.Dev
}
