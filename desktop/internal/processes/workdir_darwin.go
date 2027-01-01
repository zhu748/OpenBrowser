//go:build darwin

package processes

import "os"

// Other platform/family launch semantics remain unchanged.
func prepareBrowserWorkingDirectory(*os.Root, string, *os.File, Family) (watchdogWorkingDirectory, error) {
	return nil, nil
}
