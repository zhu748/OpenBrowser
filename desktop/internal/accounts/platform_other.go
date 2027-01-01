//go:build !linux && !darwin && !windows

package accounts

import (
	"errors"
	"os"
)

func owned(os.FileInfo, bool) bool          { return false }
func singleLink(*os.File, os.FileInfo) bool { return false }
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) {
	return r.OpenFile(name, flags, 0)
}
func lockFile(*os.File, bool) error      { return errors.New("unsupported local metadata platform") }
func syncRoot(*os.Root) error            { return errors.New("unsupported local metadata platform") }
func retrySharing(op func() error) error { return op() }
