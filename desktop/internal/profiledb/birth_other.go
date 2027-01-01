//go:build !linux && !darwin && !windows

package profiledb

import "os"

func fileBirth(*os.File, os.FileInfo) directoryBirth { return directoryBirth{} }
