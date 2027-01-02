//go:build linux || darwin

package proxies

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateFilesystemBoundary(t *testing.T) {
	s, dir := openFresh(t, nil)
	for _, p := range []string{dir, filepath.Join(dir, lockName), filepath.Join(dir, stateName)} {
		info, e := os.Stat(p)
		if e != nil || info.Mode().Perm()&0077 != 0 {
			t.Fatal("not private", e)
		}
	}
	original := body(t, dir)
	s.Close()
	state := filepath.Join(dir, stateName)
	outside := filepath.Join(t.TempDir(), "sentinel")
	if e := os.WriteFile(outside, original, 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.Remove(state); e != nil {
		t.Fatal(e)
	}
	for _, link := range []func(string, string) error{os.Symlink, os.Link} {
		if e := link(outside, state); e != nil {
			t.Fatal(e)
		}
		if _, e := Open(dir, nil); !errors.Is(e, ErrCorrupt) {
			t.Fatal("unsafe state file followed", e)
		}
		if e := os.Remove(state); e != nil {
			t.Fatal(e)
		}
	}
	if e := os.WriteFile(state, original, 0644); e != nil {
		t.Fatal(e)
	}
	if e := os.Chmod(state, 0644); e != nil {
		t.Fatal(e)
	}
	if _, e := Open(dir, nil); !errors.Is(e, ErrCorrupt) {
		t.Fatal("group-readable state accepted", e)
	}
	if e := os.Chmod(state, 0600); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(dir, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	lock := filepath.Join(dir, lockName)
	if e = os.Remove(lock); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(lock, nil, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = reopened.Create(draft(), RetainAuth()); !errors.Is(e, ErrCorrupt) {
		t.Fatal("lost lock still allowed writes", e)
	}
}

func TestDetachedCatalogAndParentAliasesRefuseOperations(t *testing.T) {
	for _, mode := range []string{"root-swap", "root-alias", "parent-swap", "parent-alias", "parent-permissions"} {
		t.Run(mode, func(t *testing.T) {
			parent := filepath.Join(t.TempDir(), "private-parent")
			if e := os.Mkdir(parent, 0700); e != nil {
				t.Fatal(e)
			}
			dir := filepath.Join(parent, "catalog")
			s, e := Open(dir, nil)
			if e != nil {
				t.Fatal(e)
			}
			defer s.Close()
			row, e := s.Create(draft(), RetainAuth())
			if e != nil {
				t.Fatal(e)
			}
			original := body(t, dir)
			held := dir
			switch mode {
			case "root-swap", "root-alias":
				held = dir + ".detached"
				if e = os.Rename(dir, held); e != nil {
					t.Fatal(e)
				}
				if mode == "root-swap" {
					e = os.Mkdir(dir, 0700)
				} else {
					e = os.Symlink(held, dir)
				}
				if e != nil {
					t.Fatal(e)
				}
			case "parent-swap", "parent-alias":
				moved := parent + ".detached"
				held = filepath.Join(moved, "catalog")
				if e = os.Rename(parent, moved); e != nil {
					t.Fatal(e)
				}
				if mode == "parent-swap" {
					if e = os.Mkdir(parent, 0700); e == nil {
						e = os.Mkdir(dir, 0700)
					}
				} else {
					e = os.Symlink(moved, parent)
				}
				if e != nil {
					t.Fatal(e)
				}
			case "parent-permissions":
				if e = os.Chmod(parent, 0777); e != nil {
					t.Fatal(e)
				}
				defer os.Chmod(parent, 0700)
			}
			if _, e = s.List(); !errors.Is(e, ErrCorrupt) {
				t.Fatal("detached root read", e)
			}
			if _, e = s.Get(row.ID); !errors.Is(e, ErrCorrupt) {
				t.Fatal(e)
			}
			if _, e = s.Create(draft(), RetainAuth()); !errors.Is(e, ErrCorrupt) {
				t.Fatal("detached root creation", e)
			}
			d := draft()
			d.Name = "Refused mutation"
			if _, e = s.Update(row.ID, row.Revision, d, RetainAuth()); !errors.Is(e, ErrCorrupt) {
				t.Fatal(e)
			}
			if !bytes.Equal(body(t, held), original) {
				t.Fatal("detached catalog modified")
			}
			if mode == "root-swap" || mode == "parent-swap" {
				if entries, e := os.ReadDir(dir); e != nil || len(entries) != 0 {
					t.Fatal("replacement directory was touched", entries, e)
				}
			}
		})
	}
}
func TestRefuseUnsafeParentBeforeCreatingLeaf(t *testing.T) {
	root := t.TempDir()
	parent := filepath.Join(root, "parent")
	if e := os.Mkdir(parent, 0700); e != nil {
		t.Fatal(e)
	}
	leaf := filepath.Join(parent, "catalog")
	if e := os.Chmod(parent, 0777); e != nil {
		t.Fatal(e)
	}
	if s, e := Open(leaf, nil); s != nil || !errors.Is(e, ErrInvalid) {
		t.Fatal(s, e)
	}
	if _, e := os.Lstat(leaf); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("writable parent modified", e)
	}
	if e := os.Chmod(parent, 0700); e != nil {
		t.Fatal(e)
	}
	alias := filepath.Join(root, "alias")
	if e := os.Symlink(parent, alias); e != nil {
		t.Fatal(e)
	}
	if s, e := Open(filepath.Join(alias, "catalog"), nil); s != nil || !errors.Is(e, ErrInvalid) {
		t.Fatal(s, e)
	}
	if _, e := os.Lstat(leaf); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("alias target modified", e)
	}
}
func TestDetachAfterPublicationReportsUncertainty(t *testing.T) {
	s, dir := openFresh(t, nil)
	p, e := s.Create(draft(), RetainAuth())
	if e != nil {
		t.Fatal(e)
	}
	moved := dir + ".detached"
	// Hook runs only after successful atomic replacement. A change to the
	// configured path at this boundary cannot authorize rollback or retry.
	s.sync = func(r *os.Root) error {
		if e := syncRoot(r); e != nil {
			return e
		}
		if e := os.Rename(dir, moved); e != nil {
			return e
		}
		return os.Mkdir(dir, 0700)
	}
	d := draft()
	d.Name = "Published to pinned root"
	out, e := s.Update(p.ID, p.Revision, d, RetainAuth())
	if !errors.Is(e, ErrDurability) || out.Revision != p.Revision+1 {
		t.Fatal(out, e)
	}
	if rows, e := os.ReadDir(dir); e != nil || len(rows) != 0 {
		t.Fatal("replacement root modified", rows, e)
	}
	state, e := decodeSnapshot(body(t, moved))
	if e != nil || len(state.Records) != 1 || state.Records[0].Name != d.Name {
		t.Fatal("published pinned record not retained", e)
	}
	if _, e = s.Get(p.ID); !errors.Is(e, ErrCorrupt) {
		t.Fatal("detached state called current", e)
	}
}
func TestPendingHardLinkPreserved(t *testing.T) {
	s, dir := openFresh(t, nil)
	p, e := s.Create(draft(), RetainAuth())
	if e != nil {
		t.Fatal(e)
	}
	s.Close()
	before := body(t, dir)
	outside := filepath.Join(t.TempDir(), "outside")
	if e = os.WriteFile(outside, []byte("outside synthetic"), 0600); e != nil {
		t.Fatal(e)
	}
	pending := filepath.Join(dir, stageName)
	if e = os.Link(outside, pending); e != nil {
		t.Fatal(e)
	}
	if other, e := Open(dir, nil); other != nil || !errors.Is(e, ErrCorrupt) {
		t.Fatal(other, e)
	}
	if b, e := os.ReadFile(outside); e != nil || string(b) != "outside synthetic" {
		t.Fatal(b, e)
	}
	if b, e := os.ReadFile(pending); e != nil || string(b) != "outside synthetic" {
		t.Fatal(b, e)
	}
	if !bytes.Equal(body(t, dir), before) {
		t.Fatal("authoritative state changed", p)
	}
}
