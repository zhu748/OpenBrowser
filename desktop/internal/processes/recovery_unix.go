//go:build linux || darwin

package processes

import (
	"errors"
	"fmt"
	"os"
)

const pendingMarker = ".openbrowser-supervisor.pending"

// The marker contains no PID. A new manager may never infer ownership of a
// surviving process from a marker or persisted process number.
func checkRecovery(dir string) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	_, err = root.Lstat(pendingMarker)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err == nil {
		return ErrRecoveryRequired
	}
	return fmt.Errorf("inspect profile recovery marker: %w", err)
}

// Keep a rooted directory descriptor for the entire run; marker operations
// refer to this directory inode even if the original path is renamed. The
// caller holds the OS lease before creating the marker.
func prepareRecovery(root *os.Root) error {
	f, err := root.OpenFile(pendingMarker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		return ErrRecoveryRequired
	}
	if err != nil {
		return err
	}
	_, writeErr := f.WriteString("A browser owned by OpenBrowser may still be running. Verify cleanup before clearing this marker.\n")
	if err := errors.Join(writeErr, f.Sync(), f.Close()); err != nil {
		return err
	}
	return syncDir(root)
}
func confirmRecovery(root *os.Root) error {
	if err := root.Remove(pendingMarker); err != nil {
		return err
	}
	if err := syncDir(root); err != nil {
		// If durability cannot be confirmed, try to restore the fail-closed
		// marker. Do not claim that the profile is safe for immediate reuse.
		return errors.Join(err, prepareRecovery(root))
	}
	return nil
}
func syncDir(root *os.Root) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}
