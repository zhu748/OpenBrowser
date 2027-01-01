//go:build !linux && !darwin && !windows

package profilebackup

import (
	"errors"
	"io/fs"
	"os"
)

var errUnsupported = errors.New("preview backups are unsupported on this platform")

func lock(*os.File) error                              { return errUnsupported }
func openRegular(*os.Root, string) (*os.File, error)   { return nil, errUnsupported }
func openStoreLock(*os.Root, string) (*os.File, error) { return nil, errUnsupported }
func syncDir(*os.Root, string) error                   { return errUnsupported }
func privateDirectory(fs.FileInfo) bool                { return false }
func noExtraLinks(*os.File) bool                       { return false }
func freeBytes(string) (int64, error)                  { return 0, errUnsupported }

func sameFilesystem(fs.FileInfo, fs.FileInfo) bool { return false }
