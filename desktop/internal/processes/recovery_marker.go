package processes

import (
	"errors"
	"fmt"
	"os"
	"strings"
)

const pendingMarker = ".openbrowser-supervisor.pending"
const supervisorWorkdirPrefix = ".openbrowser-supervisor-work-"

// IsReservedSupervisorWorkdir rejects the private per-run scratch namespace
// from backup/import even if a recovery marker has been externally removed.
// name is a slash-separated profile-relative name from the trusted backup
// walker, not a launch path. Never delete or adopt a matching directory.
func IsReservedSupervisorWorkdir(name string) bool {
	first, _, _ := strings.Cut(name, "/")
	return strings.HasPrefix(strings.ToLower(first), supervisorWorkdirPrefix)
}

// CheckManagedProfileRecovery is a read-only, point-in-time observation for
// the trusted backend, using the persisted direct profile data directory
// from its store (not a renderer path). ErrRecoveryRequired means a pending
// ownership marker exists. Any other error means the directory or marker
// could not be verified; callers must not display it as safely stopped.
// Nil means no marker was observed, NOT that a browser is definitely stopped.
// In-memory running status takes precedence for an owned live browser, and
// operations requiring exclusion must still acquire the OS lease and recheck.
// This function never creates lease files or takes actions on process IDs.
func CheckManagedProfileRecovery(dataRoot, dataDir string) error {
	dir, err := managedDataDir(dataRoot, dataDir)
	if err != nil {
		return fmt.Errorf("inspect managed profile recovery: %w", err)
	}
	return checkRecovery(dir)
}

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
