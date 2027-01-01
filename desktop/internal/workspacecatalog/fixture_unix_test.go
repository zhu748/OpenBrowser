//go:build linux || darwin

package workspacecatalog

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func privateFixture(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "workspace")
	if e := os.Mkdir(p, 0700); e != nil {
		t.Fatal(e)
	}
	return p
}
func TestWorkspaceCatalogRejectsSymlinksAndPublicDirectory(t *testing.T) {
	t.Run("symlink-root", func(t *testing.T) {
		dir := privateFixture(t)
		alias := filepath.Join(filepath.Dir(dir), "alias")
		if e := os.Symlink(dir, alias); e != nil {
			t.Fatal(e)
		}
		if c, e := Open(alias); c != nil || e == nil {
			if c != nil {
				_ = c.Close()
			}
			t.Fatal("alias admitted")
		}
	})
	t.Run("public", func(t *testing.T) {
		dir := privateFixture(t)
		if e := os.Chmod(dir, 0755); e != nil {
			t.Fatal(e)
		}
		if c, e := Open(dir); c != nil || e == nil {
			if c != nil {
				_ = c.Close()
			}
			t.Fatal("nonprivate directory admitted")
		}
	})
	t.Run("symlink-state", func(t *testing.T) {
		dir := privateFixture(t)
		c := mustOpen(t, dir)
		if e := c.Close(); e != nil {
			t.Fatal(e)
		}
		path := filepath.Join(dir, stateName)
		external := filepath.Join(filepath.Dir(dir), "external")
		if e := os.Rename(path, external); e != nil {
			t.Fatal(e)
		}
		if e := os.Symlink(external, path); e != nil {
			t.Fatal(e)
		}
		if c, e := Open(dir); c != nil || e == nil {
			if c != nil {
				_ = c.Close()
			}
			t.Fatal("linked database admitted")
		}
	})
}

// Unix must actually perform the fixture rename; no error is a substitute
// for testing the application's root-replacement guard.
func expectedOpenWorkspaceRenameDenied(error, string, string) bool { return false }

func TestWorkspaceNativeRenameDenialClassification(t *testing.T) {
	if expectedOpenWorkspaceRenameDenied(&os.LinkError{Op: "rename", Old: "workspace", New: "workspace-old", Err: syscall.EACCES}, "workspace", "workspace-old") {
		t.Fatal("Unix permission failure accepted in lieu of a real replacement")
	}
}
