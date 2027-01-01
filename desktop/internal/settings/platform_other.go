//go:build !linux && !darwin && !windows

package settings

import (
	"errors"
	"os"
)

func owned(os.FileInfo, bool) bool          { return false }
func singleLink(*os.File, os.FileInfo) bool { return false }
func lockFile(*os.File, bool) error         { return errors.New("unsupported settings store platform") }
func syncRoot(*os.Root) error               { return errors.New("unsupported settings store platform") }

func retrySharing(op func() error) error { return op() }

func regularOpen(*os.Root, string, int) (*os.File, error) { return nil, ErrInvalid }
