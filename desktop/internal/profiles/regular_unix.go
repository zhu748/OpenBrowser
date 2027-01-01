//go:build unix

package profiles

import (
	"os"
	"syscall"
)

// A regular file replaced by a FIFO between Lstat and Open must not hang.
func openRegular(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}
