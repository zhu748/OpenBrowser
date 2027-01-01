package settings

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func fixtureBytes(t *testing.T, path string) []byte {
	t.Helper()
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func fixtureWrite(t *testing.T, path string, b []byte) {
	t.Helper()
	if e := os.WriteFile(path, b, 0600); e != nil {
		t.Fatal(e)
	}
}
func fixtureRename(t *testing.T, from, to string) {
	t.Helper()
	if e := os.Rename(from, to); e != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("host denied synthetic rename with a held directory or file: %v", e)
		}
		t.Fatal(e)
	}
}
func TestSettingsVisibleRootParentAndLockIdentity(t *testing.T) {
	for _, kind := range []string{"root", "parent", "lock"} {
		t.Run(kind, func(t *testing.T) {
			s, root := openNew(t)
			before := fixtureBytes(t, filepath.Join(root, stateName))
			detachedRoot := root
			switch kind {
			case "root":
				detachedRoot = root + ".moved"
				fixtureRename(t, root, detachedRoot)
				if e := os.Mkdir(root, 0700); e != nil {
					t.Fatal(e)
				}
			case "parent":
				parent := filepath.Dir(root)
				moved := parent + ".moved"
				fixtureRename(t, parent, moved)
				defer func() {
					_ = s.Close()
					_ = os.RemoveAll(parent) // only this test's synthetic replacement
					_ = os.Rename(moved, parent)
				}()
				detachedRoot = filepath.Join(moved, filepath.Base(root))
				if e := os.MkdirAll(root, 0700); e != nil {
					t.Fatal(e)
				}
			case "lock":
				fixtureRename(t, filepath.Join(root, lockName), filepath.Join(filepath.Dir(root), "detached-lock"))
				fixtureWrite(t, filepath.Join(root, lockName), nil)
			}
			if kind != "lock" {
				fixtureWrite(t, filepath.Join(root, stateName), before)
				fixtureWrite(t, filepath.Join(root, lockName), nil)
			}
			if got, e := s.Get(); got != (Preferences{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if got, e := s.Update(1, "dark", "ru"); got != (Preferences{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if !bytes.Equal(before, fixtureBytes(t, filepath.Join(detachedRoot, stateName))) || !bytes.Equal(before, fixtureBytes(t, filepath.Join(root, stateName))) {
				t.Fatal("detached or substituted state changed")
			}
		})
	}
}

func TestSettingsParentSyncBeforeFirstLockOrSnapshot(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "settings")
	for i := 0; i < 2; i++ {
		injected := errors.New("synthetic parent flush failure")
		calls := 0
		s, e := openWithHooks(dir, func(*os.Root) error { calls++; return injected }, nil)
		if s != nil || !errors.Is(e, injected) || calls != 1 {
			t.Fatal(s, e, calls)
		}
		entries, e := os.ReadDir(dir)
		if e != nil || len(entries) != 0 {
			t.Fatal("premature lock/state creation", entries, e)
		}
	}
	s, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	p, e := s.Get()
	if e != nil || p != (Preferences{"system", "system", 1}) {
		t.Fatal(p, e)
	}
}

func TestSettingsPublicationRechecksExactPriorAndStage(t *testing.T) {
	for _, kind := range []string{"stage bytes", "stage identity", "stage hardlink", "prior bytes", "prior identity", "root detached"} {
		t.Run(kind, func(t *testing.T) {
			if runtime.GOOS == "windows" && kind == "stage hardlink" {
				t.Skip("link fixture host-dependent")
			}
			s, root := openNew(t)
			path := filepath.Join(root, stateName)
			stage := filepath.Join(root, stageName)
			before := fixtureBytes(t, path)
			var expectedPrior, expectedStage []byte
			s.beforePublish = func(s *Store) error {
				expectedPrior = before
				expectedStage = fixtureBytes(t, stage)
				switch kind {
				case "stage bytes":
					expectedStage = bytes.Replace(expectedStage, []byte("dark"), []byte("lite"), 1)
					return os.WriteFile(stage, expectedStage, 0600)
				case "stage identity":
					if e := os.Rename(stage, filepath.Join(filepath.Dir(root), "original-stage")); e != nil {
						return e
					}
					return os.WriteFile(stage, expectedStage, 0600)
				case "stage hardlink":
					return os.Link(stage, filepath.Join(filepath.Dir(root), "linked-stage"))
				case "prior bytes":
					expectedPrior = bytes.Replace(before, []byte(`"theme":"system"`), []byte(`"theme":"dark"`), 1)
					return os.WriteFile(path, expectedPrior, 0600)
				case "prior identity":
					if e := os.Rename(path, filepath.Join(filepath.Dir(root), "original-state")); e != nil {
						return e
					}
					return os.WriteFile(path, expectedPrior, 0600)
				default:
					if e := os.Rename(root, root+".moved"); e != nil {
						return e
					}
					if e := os.Mkdir(root, 0700); e != nil {
						return e
					}
					if e := os.WriteFile(path, before, 0600); e != nil {
						return e
					}
					return os.WriteFile(filepath.Join(root, lockName), nil, 0600)
				}
			}
			got, e := s.Update(1, "dark", "ru")
			if runtime.GOOS == "windows" && e != nil && !errors.Is(e, ErrCorrupt) {
				t.Skipf("host refused synthetic substitution: %v", e)
			}
			if got != (Preferences{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if !bytes.Equal(expectedPrior, fixtureBytes(t, path)) {
				t.Fatal("prior file overwritten")
			}
			if kind == "root detached" {
				if !bytes.Equal(before, fixtureBytes(t, filepath.Join(root+".moved", stateName))) || !bytes.Equal(expectedStage, fixtureBytes(t, filepath.Join(root+".moved", stageName))) {
					t.Fatal("detached state or stage changed")
				}
			} else if !bytes.Equal(expectedStage, fixtureBytes(t, stage)) {
				t.Fatal("unknown stage removed or overwritten")
			}
		})
	}
}

func TestSettingsFailedRenameDiscardsOnlyOwnedExactStage(t *testing.T) {
	s, root := openNew(t)
	before := fixtureBytes(t, filepath.Join(root, stateName))
	injected := errors.New("simulated pre-publication replacement failure")
	s.rename = func(*os.Root, string, string) error { return injected }
	p, e := s.Update(1, "dark", "ru")
	if !errors.Is(e, injected) || p != (Preferences{"system", "system", 1}) {
		t.Fatal(p, e)
	}
	if _, e = os.Lstat(filepath.Join(root, stageName)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("owned stage not discarded", e)
	}
	if !bytes.Equal(before, fixtureBytes(t, filepath.Join(root, stateName))) {
		t.Fatal("snapshot changed before publication")
	}
}

func TestSettingsPendingCleanupRejectsSubstitutedStageOrPrior(t *testing.T) {
	for _, kind := range []string{"stage bytes", "stage identity", "prior bytes", "prior identity", "root detached"} {
		t.Run(kind, func(t *testing.T) {
			s, root := openNew(t)
			path := filepath.Join(root, stateName)
			stage := filepath.Join(root, stageName)
			before := fixtureBytes(t, path)
			oldStage := []byte("synthetic interrupted stage")
			fixtureWrite(t, stage, oldStage)
			if e := s.Close(); e != nil {
				t.Fatal(e)
			}
			expectPrior, expectStage := before, oldStage
			reopened, e := openWithHooks(root, syncRoot, func(s *Store) error {
				switch kind {
				case "stage bytes":
					expectStage = []byte("synthetic substituted stage")
					return os.WriteFile(stage, expectStage, 0600)
				case "stage identity":
					if e := os.Rename(stage, filepath.Join(filepath.Dir(root), "original-stage")); e != nil {
						return e
					}
					return os.WriteFile(stage, expectStage, 0600)
				case "prior bytes":
					expectPrior = append(append([]byte(nil), before...), ' ')
					return os.WriteFile(path, expectPrior, 0600)
				case "prior identity":
					if e := os.Rename(path, filepath.Join(filepath.Dir(root), "original-state")); e != nil {
						return e
					}
					return os.WriteFile(path, expectPrior, 0600)
				default:
					if e := os.Rename(root, root+".moved"); e != nil {
						return e
					}
					if e := os.Mkdir(root, 0700); e != nil {
						return e
					}
					if e := os.WriteFile(path, before, 0600); e != nil {
						return e
					}
					if e := os.WriteFile(stage, expectStage, 0600); e != nil {
						return e
					}
					return os.WriteFile(filepath.Join(root, lockName), nil, 0600)
				}
			})
			if runtime.GOOS == "windows" && e != nil && !errors.Is(e, ErrCorrupt) {
				t.Skipf("host denied test substitution: %v", e)
			}
			if reopened != nil || !errors.Is(e, ErrCorrupt) {
				t.Fatal(reopened, e)
			}
			if !bytes.Equal(expectPrior, fixtureBytes(t, path)) || !bytes.Equal(expectStage, fixtureBytes(t, stage)) {
				t.Fatal("pending cleanup mutated state or removed stage")
			}
			if kind == "root detached" && !bytes.Equal(oldStage, fixtureBytes(t, filepath.Join(root+".moved", stageName))) {
				t.Fatal("detached pending stage removed")
			}
		})
	}
}
func TestSettingsKnownPublicationWithUncertainFlushReturnsReceipt(t *testing.T) {
	s, _ := openNew(t)
	injected := errors.New("synthetic directory flush failure")
	s.sync = func(*os.Root) error { return injected }
	p, e := s.Update(1, "dark", "ru")
	if !errors.Is(e, ErrDurability) || !errors.Is(e, injected) || errors.Is(e, ErrPublicationUnconfirmed) || p != (Preferences{"dark", "ru", 2}) {
		t.Fatal(p, e)
	}
	if got, e := s.Get(); e != nil || got != p {
		t.Fatal(got, e)
	}
}
func TestSettingsUnprovedVisiblePublicationReturnsNoReceipt(t *testing.T) {
	for _, kind := range []string{"primary bytes", "primary identity", "root detached"} {
		t.Run(kind, func(t *testing.T) {
			s, root := openNew(t)
			path := filepath.Join(root, stateName)
			before := fixtureBytes(t, path)
			var published []byte
			s.sync = func(*os.Root) error {
				published = fixtureBytes(t, path)
				switch kind {
				case "primary bytes":
					return os.WriteFile(path, before, 0600)
				case "primary identity":
					if e := os.Rename(path, filepath.Join(filepath.Dir(root), "published-state")); e != nil {
						return e
					}
					return os.WriteFile(path, published, 0600)
				default:
					if e := os.Rename(root, root+".moved"); e != nil {
						return e
					}
					if e := os.Mkdir(root, 0700); e != nil {
						return e
					}
					if e := os.WriteFile(path, before, 0600); e != nil {
						return e
					}
					return os.WriteFile(filepath.Join(root, lockName), nil, 0600)
				}
			}
			got, e := s.Update(1, "dark", "ru")
			if runtime.GOOS == "windows" && errors.Is(e, ErrDurability) {
				t.Skipf("host denied injected substitution after rename: %v", e)
			}
			if got != (Preferences{}) || !errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrDurability) {
				t.Fatal(got, e)
			}
			actual, parseErr := decode(published)
			if parseErr != nil || actual != (Preferences{"dark", "ru", 2}) {
				t.Fatal(actual, parseErr)
			}
			if get, e := s.Get(); get != (Preferences{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(get, e)
			}
			if get, e := s.Update(2, "light", "en"); get != (Preferences{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(get, e)
			}
			if kind == "primary identity" && !bytes.Equal(published, fixtureBytes(t, filepath.Join(filepath.Dir(root), "published-state"))) {
				t.Fatal("previous published bytes lost")
			}
			if kind == "root detached" && !bytes.Equal(published, fixtureBytes(t, filepath.Join(root+".moved", stateName))) {
				t.Fatal("detached published bytes lost")
			}
			if kind == "primary bytes" {
				// A subsequently restored path cannot clear an uncertain store.
				fixtureWrite(t, path, published)
				if _, e := s.Get(); !errors.Is(e, ErrCorrupt) {
					t.Fatal("unconfirmed store resumed silently", e)
				}
			}
		})
	}
}
func TestSettingsAcceptsValidatedFreshSnapshotButNotInterveningEdit(t *testing.T) {
	// Per-operation fresh-read semantics are retained: valid changes between
	// operations are observed, but same-revision edits during a CAS are not.
	s, root := openNew(t)
	body := fixtureBytes(t, filepath.Join(root, stateName))
	fixtureWrite(t, filepath.Join(root, stateName), bytes.Replace(body, []byte(`"theme":"system"`), []byte(`"theme":"light"`), 1))
	p, e := s.Get()
	if e != nil || p.Theme != "light" || p.Revision != 1 {
		t.Fatal(p, e)
	}
	s.beforePublish = func(*Store) error {
		return os.WriteFile(filepath.Join(root, stateName), []byte(strings.Replace(string(body), `"theme":"system"`, `"theme":"dark"`, 1)), 0600)
	}
	if got, e := s.Update(1, "system", "en"); got != (Preferences{}) || !errors.Is(e, ErrCorrupt) {
		t.Fatal(got, e)
	}
}
