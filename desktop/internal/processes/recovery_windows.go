//go:build windows

package processes

import "os"

// Windows browser ownership is implemented by a kill-on-close Job Object,
// not a separate POSIX watchdog process.
func RunWatchdogIfRequested() bool { return false }

// Windows does not support opening a normal directory for File.Sync via Go.
// The pending file itself is flushed before spawning; this guards abrupt
// process termination. Do not claim a directory-entry power loss guarantee.
func syncDir(_ *os.Root) error { return nil }
