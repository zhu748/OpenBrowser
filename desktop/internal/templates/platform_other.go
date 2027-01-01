//go:build !linux && !darwin && !windows

package templates

import (
	"errors"
	"os"
)

func trustedParent(os.FileInfo) bool                                   { return false }
func regularOpen(r *os.Root, name string, flags int) (*os.File, error) { return nil, ErrIO }
func privateOwner(os.FileInfo) bool                                    { return false }
func singleLink(*os.File, os.FileInfo) bool                            { return false }
func lockFile(*os.File, bool) error                                    { return errors.New("unsupported template catalog platform") }
func syncRoot(*os.Root) error                                          { return errors.New("unsupported template catalog platform") }

func retrySharing(op func() error) error { return op() }
