//go:build unix && !linux && !darwin

package legacymigration

import "os"

func backupLocalFilesystem(*os.File) bool { return false }
