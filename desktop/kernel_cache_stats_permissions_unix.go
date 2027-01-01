//go:build !windows

package main

import (
	"os"
	"path/filepath"
)

// Read-only ownership/permission verification; never prepare or repair paths.
func cacheStatsRootProof(path string) (cacheStatsDirectoryProof, bool) {
	if !filepath.IsAbs(path) || filepath.Base(path) != "kernel-cache" {
		return cacheStatsDirectoryProof{}, false
	}
	var result cacheStatsDirectoryProof
	for i, p := range []string{filepath.Dir(path), path} {
		info, e := os.Lstat(p)
		if e != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !privatePreviewDirectory(info) {
			return cacheStatsDirectoryProof{}, false
		}
		if i == 0 {
			result.parent = info
		} else {
			result.root = info
		}
	}
	return result, true
}
