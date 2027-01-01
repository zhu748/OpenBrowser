//go:build windows

package main

import "path/filepath"

// Read only the fixed directories' native security descriptors. The existing
// preview helper rejects reparse points and nonpersistent ACL volumes; no ACL
// or directory is modified, and no cache entry is opened by this check.
func cacheStatsRootProof(path string) (cacheStatsDirectoryProof, bool) {
	if !filepath.IsAbs(path) || filepath.Base(path) != "kernel-cache" {
		return cacheStatsDirectoryProof{}, false
	}
	user, ok := currentPreviewSID()
	if !ok {
		return cacheStatsDirectoryProof{}, false
	}
	var result cacheStatsDirectoryProof
	for i, p := range []string{filepath.Dir(path), path} {
		h, e := openPreviewDirectory(p, winSecurityRead)
		if e != nil {
			return cacheStatsDirectoryProof{}, false
		}
		ok := h.permissionsAllowed(user, false) && h.visibleAt(p)
		h.close()
		if !ok {
			return cacheStatsDirectoryProof{}, false
		}
		if i == 0 {
			result.parent = h.identity
		} else {
			result.root = h.identity
		}
	}
	return result, true
}
