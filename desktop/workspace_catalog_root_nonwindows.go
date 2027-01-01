//go:build !windows

package main

import (
	"errors"
	"os"
	"path/filepath"
)

// Keep the new SQLite catalog in a dedicated private sibling directory under
// the already validated preview root; never inside browser-data or legacy data.
func prepareWorkspaceCatalogRoot(parent string) (string, error) {
	if !filepath.IsAbs(parent) || filepath.Clean(parent) != parent {
		return "", errWorkspaceCatalogUnavailable
	}
	before, e := os.Lstat(parent)
	if e != nil || !before.IsDir() || !privatePreviewDirectory(before) {
		return "", errWorkspaceCatalogUnavailable
	}
	r, e := os.OpenRoot(parent)
	if e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	defer r.Close()
	held, e := r.Stat(".")
	if e != nil || !held.IsDir() || !os.SameFile(held, before) || !privatePreviewDirectory(held) {
		return "", errWorkspaceCatalogUnavailable
	}
	if e = r.Mkdir(workspaceCatalogLeaf, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return "", errWorkspaceCatalogUnavailable
	}
	path := filepath.Join(parent, workspaceCatalogLeaf)
	info, e := r.Lstat(workspaceCatalogLeaf)
	if e != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0077 != 0 || !privatePreviewDirectory(info) {
		return "", errWorkspaceCatalogUnavailable
	}
	child, e := r.OpenRoot(workspaceCatalogLeaf)
	if e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	defer child.Close()
	pinned, e := child.Stat(".")
	if e != nil || !os.SameFile(info, pinned) || !privatePreviewDirectory(pinned) || pinned.Mode().Perm()&0077 != 0 {
		return "", errWorkspaceCatalogUnavailable
	}
	// Persist the newly allocated directory entry (or a prior interrupted
	// first creation) before the independent catalog is allowed to publish.
	// The catalog's own durable file replacement then syncs this child.
	directory, e := r.Open(".")
	if e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	if e = errors.Join(directory.Sync(), directory.Close()); e != nil {
		return "", errWorkspaceCatalogUnavailable
	}
	visible, e := os.Lstat(path)
	if e != nil || !os.SameFile(pinned, visible) || !visible.IsDir() || visible.Mode().Perm()&0077 != 0 || !privatePreviewDirectory(visible) {
		return "", errWorkspaceCatalogUnavailable
	}
	parentNow, e := os.Lstat(parent)
	if e != nil || !os.SameFile(held, parentNow) || !parentNow.IsDir() || !privatePreviewDirectory(parentNow) {
		return "", errWorkspaceCatalogUnavailable
	}
	return path, nil
}
