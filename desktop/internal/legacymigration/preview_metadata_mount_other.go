//go:build !linux && !windows

package legacymigration

import "os"

// No proven normalized mount-identity rule for this platform (including
// Darwin APFS firmlinks). Export is deliberately unavailable; the unrelated
// read-only compatibility check remains supported.
func previewMetadataAncestorSafe(i os.FileInfo) bool {
	return i != nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0
}
func samePreviewExportMount(_, _ string, _, _ *os.File) bool { return false }
