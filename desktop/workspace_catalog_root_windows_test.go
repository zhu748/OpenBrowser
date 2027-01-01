//go:build windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func workspaceCatalogTestParent(t *testing.T) string { t.Helper(); return previewFixture(t, "") }
func TestWorkspaceCatalogPrivateRootRejected(t *testing.T) {
	parent := workspaceCatalogTestParent(t)
	child := filepath.Join(parent, workspaceCatalogLeaf)
	if e := os.Mkdir(child, 0700); e != nil {
		t.Fatal(e)
	}
	// A broad inheritable reader must never be accepted for local catalog files.
	applyFixtureDACL(t, child, privateFixtureDACL(t, "(A;OICI;FR;;;BU)"))
	before := aclText(t, child)
	if got, e := prepareWorkspaceCatalogRoot(parent); e == nil || got != "" {
		t.Fatal("catalog exposed by broad ACL accepted", e)
	}
	if aclText(t, child) != before {
		t.Fatal("rejected catalog ACL changed")
	}
}
