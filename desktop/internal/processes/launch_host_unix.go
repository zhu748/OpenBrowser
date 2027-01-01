//go:build linux || darwin

package processes

// CheckBrowserLaunchHost is the platform admission preflight; on POSIX,
// native browser sandbox compatibility is still established by actual launch.
func CheckBrowserLaunchHost(_ Family) error { return nil }
