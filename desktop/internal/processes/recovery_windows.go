//go:build windows

package processes

// The Windows kill-on-close job guarantees host crash cleanup of processes
// owned by the job, without a separate POSIX watchdog.
func RunWatchdogIfRequested() bool { return false }
func checkRecovery(_ string) error { return nil }
