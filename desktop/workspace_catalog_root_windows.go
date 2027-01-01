//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// Reuse the preview root's native owner/ACL and held-directory contract for
// the separate catalog child. Never rewrite an existing ACL or accept a
// symlink/reparse point. Inheritance must remain private for future files.
func prepareWorkspaceCatalogRoot(path string) (string, error) {
	if !localWindowsDirectoryPath(path) || filepath.Clean(path) != path {
		return "", errWorkspaceCatalogUnavailable
	}
	user, ok := currentPreviewSID()
	if !ok {
		return "", errWorkspaceCatalogUnavailable
	}
	parent, e := openPreviewDirectory(path, winSecurityRead)
	if e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	defer parent.close()
	canonical, ok := parent.canonicalPath()
	if !ok || !parent.visibleAt(path) || !parent.visibleAt(canonical) || !parent.permissionsAllowed(user, false) {
		return "", errWorkspaceCatalogUnavailable
	}
	r, e := os.OpenRoot(canonical)
	if e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	defer r.Close()
	held, e := r.Stat(".")
	if e != nil || !os.SameFile(held, parent.identity) {
		return "", errWorkspaceCatalogUnavailable
	}
	if !parent.permissionsAllowed(user, false) || !parent.visibleAt(canonical) {
		return "", errWorkspaceCatalogUnavailable
	}
	if e = r.Mkdir(workspaceCatalogLeaf, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return "", errWorkspaceCatalogUnavailable
	}
	info, e := r.Lstat(workspaceCatalogLeaf)
	if e != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", errWorkspaceCatalogUnavailable
	}
	childPath := filepath.Join(canonical, workspaceCatalogLeaf)
	child, e := openPreviewDirectory(childPath, winSecurityRead)
	if e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	defer child.close()
	if !os.SameFile(info, child.identity) || !child.permissionsAllowed(user, false) {
		return "", errWorkspaceCatalogUnavailable
	}
	usable, e := openPreviewDirectory(childPath, winSecurityRead|windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE|windows.FILE_TRAVERSE)
	if e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	defer usable.close()
	if !os.SameFile(child.identity, usable.identity) {
		return "", errWorkspaceCatalogUnavailable
	}
	again, e := r.Lstat(workspaceCatalogLeaf)
	if e != nil || !again.IsDir() || again.Mode()&os.ModeSymlink != 0 || !os.SameFile(child.identity, again) || !child.permissionsAllowed(user, false) || !child.visibleAt(childPath) {
		return "", errWorkspaceCatalogUnavailable
	}
	if !parent.permissionsAllowed(user, false) || !parent.visibleAt(path) || !parent.visibleAt(canonical) {
		return "", errWorkspaceCatalogUnavailable
	}
	return childPath, nil
}
