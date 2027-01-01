//go:build linux

package legacymigration

import (
	"os"

	"golang.org/x/sys/unix"
)

// Fail closed for unknown/network/FUSE filesystems. Local overlay/tmpfs are
// needed by synthetic CI; durability guarantees are still filesystem/host
// dependent. This is an initial supported local backend, not a universal FS.
func backupLocalFilesystem(f *os.File) bool {
	var stat unix.Statfs_t
	if unix.Fstatfs(int(f.Fd()), &stat) != nil {
		return false
	}
	switch uint32(stat.Type) {
	case unix.EXT4_SUPER_MAGIC, unix.XFS_SUPER_MAGIC, unix.BTRFS_SUPER_MAGIC, unix.TMPFS_MAGIC, unix.OVERLAYFS_SUPER_MAGIC, unix.F2FS_SUPER_MAGIC, unix.RAMFS_MAGIC:
		return true
	default:
		return false
	}
}
