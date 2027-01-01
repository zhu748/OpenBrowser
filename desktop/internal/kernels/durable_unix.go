//go:build !windows

package kernels

import (
	"io/fs"
	"os"
)

func syncDir(path string) error {
	f, e := os.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}
func privateRoot(fi fs.FileInfo) bool { return fi.Mode().Perm()&0022 == 0 }
