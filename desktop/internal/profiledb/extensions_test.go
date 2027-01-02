package profiledb

import (
	"errors"
	"path/filepath"
	"testing"
)

func extID(c byte) string {
	s := make([]byte, 64)
	for i := range s {
		s[i] = c
	}
	return string(s)
}

// TestSetProfileExtensionsPersistsAndRefusesOtherFamilies covers the
// assignment rules: only Chromium, digest-shaped unique ids, revision
// check, no-op on identical input, persistence across reopen and clear.
func TestSetProfileExtensionsPersistsAndRefusesOtherFamilies(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "profiles")
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	base := simple()
	chromium := base
	firefox := ProfileDraft{Name: "f", Family: Firefox, Version: base.Version, KernelDigest: base.KernelDigest}
	c, err := s.CreateProfile(chromium)
	if err != nil {
		t.Fatal(err)
	}
	f, err := s.CreateProfile(firefox)
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{extID('b'), extID('a')}
	got, err := s.SetProfileExtensions(c.ID, c.Revision, ids)
	if err != nil {
		t.Fatal(err)
	}
	if got.Revision != c.Revision+1 || got.ExtensionIDs == nil || len(got.ExtensionIDs.IDs) != 2 || got.ExtensionIDs.IDs[0] != extID('a') {
		t.Fatalf("assignment not stored sorted: %+v", got.ExtensionIDs)
	}
	if again, err := s.SetProfileExtensions(c.ID, got.Revision, []string{extID('a'), extID('b')}); err != nil || again.Revision != got.Revision {
		t.Fatal("identical assignment must be a no-op", err, again.Revision)
	}
	if _, err := s.SetProfileExtensions(c.ID, c.Revision, ids); !errors.Is(err, ErrStale) {
		t.Fatal("stale revision accepted", err)
	}
	if _, err := s.SetProfileExtensions(c.ID, got.Revision, []string{extID('a'), extID('a')}); !errors.Is(err, ErrInvalid) {
		t.Fatal("duplicate ids accepted", err)
	}
	if _, err := s.SetProfileExtensions(c.ID, got.Revision, []string{"not-a-digest"}); !errors.Is(err, ErrInvalid) {
		t.Fatal("malformed id accepted", err)
	}
	if _, err := s.SetProfileExtensions(f.ID, f.Revision, ids); !errors.Is(err, ErrExtensionsUnsupported) {
		t.Fatal("Firefox assignment accepted", err)
	}
	if fp, err := s.GetProfile(f.ID); err != nil || fp.ExtensionIDs != nil {
		t.Fatal("refused assignment was recorded", err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	back, err := reopened.GetProfile(c.ID)
	if err != nil || !sameProfile(back, got) {
		t.Fatalf("assignment not persisted: %+v %v", back.ExtensionIDs, err)
	}
	// A record carrying the field for a non-Chromium family is corrupt.
	raw := reopened.state.copy()
	p := raw.Profiles[f.ID]
	p.ExtensionIDs = &ExtensionSet{IDs: []string{extID('a')}}
	raw.Profiles[f.ID] = p
	if raw.validate() {
		t.Fatal("Firefox record with extensions validated")
	}
	cleared, err := reopened.SetProfileExtensions(c.ID, back.Revision, nil)
	if err != nil || cleared.ExtensionIDs != nil {
		t.Fatal("clear failed", err, cleared.ExtensionIDs)
	}
}
