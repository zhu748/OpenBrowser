//go:build !linux && !darwin && !windows

package profiledb

import (
	"errors"
	"os"
)

func lockExclusive(*os.File) (bool, error) { return false, errors.New("platform lock unavailable") }
func replaceState(*Store, string) error    { return errors.New("platform replacement unavailable") }
func syncDir(*os.Root, string) error       { return errors.New("platform directory sync unavailable") }

func owned(os.FileInfo, bool) bool                        { return false }
func regularOpen(*os.Root, string, int) (*os.File, error) { return nil, ErrInvalid }
func singleLink(*os.File, os.FileInfo) bool               { return false }
