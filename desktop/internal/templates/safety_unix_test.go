//go:build linux || darwin

package templates

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateFilesystemBoundary(t *testing.T) {
	s, dir := fresh(t)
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
		if _, e := Open(dir); !errors.Is(e, ErrCorrupt) {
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
	if _, e := Open(dir); !errors.Is(e, ErrCorrupt) {
		t.Fatal("group-readable state accepted", e)
	}
	if e := os.Chmod(state, 0600); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(dir)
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
	if _, e = reopened.Create(draft()); !errors.Is(e, ErrCorrupt) {
		t.Fatal("lost lock still allowed writes", e)
	}
}

func TestDetachedTemplateRootFailsClosed(t *testing.T) {
	s, dir := fresh(t)
	p, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	before := body(t, dir)
	detached := dir + "-detached"
	if e = os.Rename(dir, detached); e != nil {
		t.Fatal(e)
	}
	replacement, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer replacement.Close()
	next, e := replacement.Create(firefoxDraft())
	if e != nil {
		t.Fatal(e)
	}
	newBytes := body(t, dir)
	if _, e = s.List(); !errors.Is(e, ErrCorrupt) {
		t.Fatal("detached root read succeeded", e)
	}
	if _, e = s.Create(draft()); !errors.Is(e, ErrCorrupt) {
		t.Fatal("detached root create succeeded", e)
	}
	d := draft()
	d.Name = "must not publish"
	if _, e = s.Update(p.ID, p.Revision, d); !errors.Is(e, ErrCorrupt) {
		t.Fatal("detached root update succeeded", e)
	}
	if got := body(t, detached); string(got) != string(before) {
		t.Fatal("detached record changed")
	}
	if got := body(t, dir); string(got) != string(newBytes) {
		t.Fatal("replacement record changed")
	}
	if got, e := replacement.Get(next.ID); e != nil || got != next {
		t.Fatal("replacement catalog unavailable", e)
	}
}

func TestStageIdentityRefusesReplacement(t *testing.T) {
	s, dir := fresh(t)
	stage := filepath.Join(dir, stageName)
	if e := os.WriteFile(stage, []byte("original synthetic stage"), 0600); e != nil {
		t.Fatal(e)
	}
	identity, e := os.Stat(stage)
	if e != nil {
		t.Fatal(e)
	}
	old := stage + ".old"
	// Preserve old inode to make the substitution deterministic.
	if e = os.Rename(stage, old); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(stage, []byte("replacement synthetic stage"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = s.removeStageIfMatching(identity); !errors.Is(e, ErrCorrupt) {
		t.Fatal("replacement accepted for cleanup", e)
	}
	if body, e := os.ReadFile(stage); e != nil || string(body) != "replacement synthetic stage" {
		t.Fatal("other stage removed", e)
	}
}
