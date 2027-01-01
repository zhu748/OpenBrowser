//go:build !linux && !darwin && !windows

package proxies

import (
	"errors"
	"os"
)

func owned(os.FileInfo, bool) bool { return false }
func regularOpen(*os.Root, string, int) (*os.File, error) {
	return nil, errors.New("unsupported proxy catalog platform")
}
func singleLink(*os.File, os.FileInfo) bool { return false }
func lockFile(*os.File, bool) error         { return errors.New("unsupported proxy catalog platform") }
func syncRoot(*os.Root) error               { return errors.New("unsupported proxy catalog platform") }

func retrySharing(op func() error) error { return op() }
