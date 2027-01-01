//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func workspaceCatalogTestParent(t *testing.T) string {
	t.Helper()
	root, e := filepath.EvalSymlinks(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	return root
}
func TestWorkspaceCatalogPrivateRootRejected(t *testing.T) {
	parent := workspaceCatalogTestParent(t)
	child := filepath.Join(parent, workspaceCatalogLeaf)
	outside := t.TempDir()
	if e := os.Symlink(outside, child); e != nil {
		t.Fatal(e)
	}
	if got, e := prepareWorkspaceCatalogRoot(parent); e == nil || got != "" {
		t.Fatal("linked catalog accepted", e)
	}
	if e := os.Remove(child); e != nil {
		t.Fatal(e)
	}
	if e := os.Mkdir(child, 0755); e != nil {
		t.Fatal(e)
	}
	if e := os.Chmod(child, 0755); e != nil {
		t.Fatal(e)
	}
	if got, e := prepareWorkspaceCatalogRoot(parent); e == nil || got != "" {
		t.Fatal("world-readable catalog accepted", e)
	}
	info, e := os.Stat(child)
	if e != nil || info.Mode().Perm() != 0755 {
		t.Fatal("rejected root mode changed", e)
	}
}
