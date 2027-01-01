//go:build linux || darwin

package settings

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestUnsafeNodesRejected(t *testing.T) {
	for _, kind := range []string{"symlink", "hardlink", "permissions"} {
		t.Run(kind, func(t *testing.T) {
			s, dir := openNew(t)
			path := filepath.Join(dir, stateName)
			outside := filepath.Join(filepath.Dir(dir), "other")
			b, e := os.ReadFile(path)
			if e != nil {
				t.Fatal(e)
			}
			if e = os.WriteFile(outside, b, 0600); e != nil {
				t.Fatal(e)
			}
			if e = os.Remove(path); e != nil {
				t.Fatal(e)
			}
			switch kind {
			case "symlink":
				e = os.Symlink(outside, path)
			case "hardlink":
				e = os.Link(outside, path)
			case "permissions":
				e = os.WriteFile(path, b, 0600)
				if e == nil {
					e = os.Chmod(path, 0644)
				}
			}
			if e != nil {
				t.Fatal(e)
			}
			if _, e = s.Update(1, "dark", "en"); !errors.Is(e, ErrCorrupt) {
				t.Fatal(e)
			}
			actual, e := os.ReadFile(outside)
			if e != nil || string(actual) != string(b) {
				t.Fatal("outside target modified", e)
			}
		})
	}
}
func TestRejectRedirectedPreviewParent(t *testing.T) {
	base := t.TempDir()
	other := filepath.Join(base, "not-preview")
	if e := os.Mkdir(other, 0700); e != nil {
		t.Fatal(e)
	}
	alias := filepath.Join(base, "preview")
	if e := os.Symlink(other, alias); e != nil {
		t.Fatal(e)
	}
	if s, e := Open(filepath.Join(alias, "settings")); !errors.Is(e, ErrInvalid) {
		if s != nil {
			s.Close()
		}
		t.Fatal(e)
	}
	entries, e := os.ReadDir(other)
	if e != nil || len(entries) != 0 {
		t.Fatal("redirect target modified", e)
	}
}

func TestSettingsPrivateRootAndTrustedParentPermissionsRemainRequired(t *testing.T) {
	for _, which := range []string{"root", "parent"} {
		t.Run(which, func(t *testing.T) {
			s, dir := openNew(t)
			path := dir
			if which == "parent" {
				path = filepath.Dir(dir)
			}
			if e := os.Chmod(path, 0770); e != nil {
				t.Fatal(e)
			}
			defer os.Chmod(path, 0700)
			if _, e := s.Get(); !errors.Is(e, ErrCorrupt) {
				t.Fatal(e)
			}
			if got, e := s.Update(1, "dark", "en"); got != (Preferences{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
		})
	}
}
