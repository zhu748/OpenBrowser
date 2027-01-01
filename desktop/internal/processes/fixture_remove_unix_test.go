//go:build darwin || linux

package processes

import "os"

func removeFixtureImageAfterConfirmedExit(path string) error {
	return os.Remove(path)
}
