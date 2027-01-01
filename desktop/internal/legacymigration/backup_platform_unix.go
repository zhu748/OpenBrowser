//go:build unix

package legacymigration

import (
	"errors"
	"os"
	"syscall"
)

func backupLocalPath(string) bool { return true }
func backupDirectorySafe(root *os.Root, i os.FileInfo, private bool) bool {
	s, ok := i.Sys().(*syscall.Stat_t)
	if !ok || !i.IsDir() || i.Mode()&os.ModeSymlink != 0 || (private && (i.Mode().Perm()&0077 != 0 || s.Uid != uint32(os.Geteuid()))) {
		return false
	}
	f, e := root.Open(".")
	if e != nil {
		return false
	}
	defer f.Close()
	actual, e := f.Stat()
	return e == nil && os.SameFile(i, actual) && backupLocalFilesystem(f)
}
func backupSourceFileSafe(_ *os.File, i os.FileInfo, _ *os.Root, parent os.FileInfo) bool {
	a, okA := i.Sys().(*syscall.Stat_t)
	b, okB := parent.Sys().(*syscall.Stat_t)
	return okA && okB && i.Mode().IsRegular() && a.Nlink == 1 && a.Dev == b.Dev
}
func backupPrivateFile(f *os.File) bool {
	i, e := f.Stat()
	if e != nil || !i.Mode().IsRegular() || i.Mode().Perm()&0077 != 0 {
		return false
	}
	s, ok := i.Sys().(*syscall.Stat_t)
	return ok && s.Uid == uint32(os.Geteuid())
}
func syncBackupRoot(root *os.Root) error {
	f, e := root.Open(".")
	if e != nil {
		return e
	}
	return errors.Join(f.Sync(), f.Close())
}
