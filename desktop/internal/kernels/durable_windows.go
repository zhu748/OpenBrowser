//go:build windows

package kernels

import "io/fs"

// Windows mode bits do not describe its ACL. Use per-user application data;
// regular file contents are flushed. Directory-fsync durability is not claimed.
func syncDir(string) error         { return nil }
func privateRoot(fs.FileInfo) bool { return true }
