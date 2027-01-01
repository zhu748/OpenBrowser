//go:build linux || darwin

package proxies

import (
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
