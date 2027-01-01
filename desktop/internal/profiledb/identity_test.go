package profiledb

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func renameSynthetic(t *testing.T, from, to string) {
	t.Helper()
	if e := os.Rename(from, to); e != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("host denied synthetic rename while handles held: %v", e)
		}
		t.Fatal(e)
	}
}
func mustWrite(t *testing.T, name string, body []byte) {
	t.Helper()
	if e := os.WriteFile(name, body, 0600); e != nil {
		t.Fatal(e)
	}
}

func TestProfileRootAndParentDetachmentRefused(t *testing.T) {
	for _, which := range []string{"root", "parent", "browser data", "lock"} {
		t.Run(which, func(t *testing.T) {
			s, root := fresh(t)
			p, e := s.CreateProfile(simple())
			if e != nil {
				t.Fatal(e)
			}
			dir, e := s.PrepareDataDir(p.ID, p.Revision)
			if e != nil {
				t.Fatal(e)
			}
			marker(t, dir, "preserved")
			before := content(t, filepath.Join(root, stateName))
			var path, detachedRoot, detachedData string
			switch which {
			case "root":
				path = root
				detachedRoot = root + ".moved"
				detachedData = filepath.Join(detachedRoot, browserData, p.DataDirID)
			case "parent":
				path = filepath.Dir(root)
				detachedRoot = filepath.Join(path+".moved", filepath.Base(root))
				detachedData = filepath.Join(detachedRoot, browserData, p.DataDirID)
			case "browser data":
				path = s.DataRoot()
				detachedRoot = root
				detachedData = filepath.Join(path+".moved", p.DataDirID)
			case "lock":
				path = filepath.Join(root, lockName)
				detachedRoot = root
				detachedData = dir
			}
			renameSynthetic(t, path, path+".moved")
			if which == "parent" {
				// Restore the synthetic TempDir path only after a successful
				// detach, before its registered cleanup.
				defer func() { _ = os.RemoveAll(path); _ = os.Rename(path+".moved", path) }()
			}
			if which == "lock" {
				mustWrite(t, path, nil)
			} else {
				if e = os.Mkdir(path, 0700); e != nil {
					t.Fatal(e)
				}
				// A substitute root may be made to look legitimate. Its
				// contents never establish ownership of the old open lock.
				if which == "root" || which == "parent" {
					if e = os.MkdirAll(filepath.Join(root, browserData, p.DataDirID), 0700); e != nil {
						t.Fatal(e)
					}
					mustWrite(t, filepath.Join(root, stateName), before)
					mustWrite(t, filepath.Join(root, lockName), nil)
				} else if e = os.Mkdir(filepath.Join(path, p.DataDirID), 0700); e != nil {
					t.Fatal(e)
				}
			}
			if got, e := s.ListProfiles(); got != nil || !errors.Is(e, ErrCorrupt) {
				t.Fatal("detached state still listed", got, e)
			}
			if got, e := s.GetProfile(p.ID); got != (Profile{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if got, e := s.PrepareDataDir(p.ID, p.Revision); got != "" || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if got, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p)); got != nil || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			d := p.ProfileDraft
			d.Name = "must not publish"
			if got, e := s.UpdateProfile(p.ID, p.Revision, d); got != (Profile{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if !bytes.Equal(before, content(t, filepath.Join(detachedRoot, stateName))) || string(content(t, filepath.Join(detachedData, fixtureName))) != "preserved" {
				t.Fatal("detached original modified")
			}
		})
	}
}
func TestProfileStoreRejectsChangedExactStateAndPreservesForeignBytes(t *testing.T) {
	for _, kind := range []string{"in-place", "same bytes different inode", "symlink", "hardlink"} {
		t.Run(kind, func(t *testing.T) {
			if runtime.GOOS == "windows" && (kind == "symlink" || kind == "hardlink") {
				t.Skip("link fixture host-dependent")
			}
			s, root := fresh(t)
			p, e := s.CreateProfile(simple())
			if e != nil {
				t.Fatal(e)
			}
			path := filepath.Join(root, stateName)
			before := content(t, path)
			switch kind {
			case "in-place":
				body := bytes.Replace(before, []byte(p.Name), []byte("改名窗口"), 1)
				if bytes.Equal(body, before) {
					t.Fatal("fixture unchanged")
				}
				mustWrite(t, path, body)
			case "same bytes different inode":
				renameSynthetic(t, path, path+".moved")
				mustWrite(t, path, before)
			case "symlink":
				renameSynthetic(t, path, path+".moved")
				if e = os.Symlink(path+".moved", path); e != nil {
					t.Fatal(e)
				}
			case "hardlink":
				if e = os.Link(path, path+".alias"); e != nil {
					t.Fatal(e)
				}
			}
			want := content(t, path)
			d := p.ProfileDraft
			d.Name = "must not overwrite"
			if got, e := s.UpdateProfile(p.ID, p.Revision, d); got != (Profile{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if got, e := s.GetProfile(p.ID); got != (Profile{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if !bytes.Equal(want, content(t, path)) {
				t.Fatal("changed state overwritten")
			}
		})
	}
}
func TestProfileStageAndPriorRecheckedImmediatelyBeforeRename(t *testing.T) {
	for _, kind := range []string{"stage content", "stage identity", "prior content", "prior identity"} {
		t.Run(kind, func(t *testing.T) {
			s, root := fresh(t)
			p, e := s.CreateProfile(simple())
			if e != nil {
				t.Fatal(e)
			}
			path := filepath.Join(root, stateName)
			before := content(t, path)
			var staged string
			var preserved []byte
			s.beforePublish = func(s *Store, stage string) error {
				staged = filepath.Join(root, stage)
				switch kind {
				case "stage content":
					preserved = []byte("synthetic substituted stage")
					return os.WriteFile(staged, preserved, 0600)
				case "stage identity":
					preserved = content(t, staged)
					if e := os.Rename(staged, staged+".moved"); e != nil {
						return e
					}
					return os.WriteFile(staged, preserved, 0600)
				case "prior content":
					preserved = append(append([]byte(nil), before...), []byte(" ")...)
					return os.WriteFile(path, preserved, 0600)
				default:
					preserved = before
					if e := os.Rename(path, path+".moved"); e != nil {
						return e
					}
					return os.WriteFile(path, preserved, 0600)
				}
			}
			d := p.ProfileDraft
			d.Name = "candidate"
			got, e := s.UpdateProfile(p.ID, p.Revision, d)
			if runtime.GOOS == "windows" && e != nil && !errors.Is(e, ErrCorrupt) {
				t.Skipf("host denied test replacement: %v", e)
			}
			if got != (Profile{}) || !errors.Is(e, ErrCorrupt) {
				t.Fatal(got, e)
			}
			if strings.HasPrefix(kind, "stage") {
				if !bytes.Equal(before, content(t, path)) || !bytes.Equal(preserved, content(t, staged)) {
					t.Fatal("stage identity/bytes overwritten or deleted")
				}
			} else {
				if !bytes.Equal(preserved, content(t, path)) {
					t.Fatal("prior state overwritten")
				}
				if _, e = os.Stat(staged); e != nil {
					t.Fatal("staged data removed while prior changed", e)
				}
			}
		})
	}
}
func TestProfilePublicationWithoutVisibleProofIsNotDurabilityReceipt(t *testing.T) {
	for _, kind := range []string{"state overwritten", "root detached", "candidate directory replaced"} {
		t.Run(kind, func(t *testing.T) {
			s, root, p, c := prepared(t)
			before := content(t, filepath.Join(root, stateName))
			realSync := s.syncDirectory
			s.syncDirectory = func(r *os.Root, name string) error {
				if r != s.root || name != "." {
					return realSync(r, name)
				}
				switch kind {
				case "state overwritten":
					return os.WriteFile(filepath.Join(root, stateName), before, 0600)
				case "root detached":
					if e := os.Rename(root, root+".moved"); e != nil {
						return e
					}
					return os.Mkdir(root, 0700)
				default:
					if e := os.Rename(c.Directory(), c.Directory()+".moved"); e != nil {
						return e
					}
					return os.Mkdir(c.Directory(), 0700)
				}
			}
			v, e := s.CommitGeneration(c, verifyMarker("copied backup"))
			if runtime.GOOS == "windows" && errors.Is(e, ErrDurabilityUncertain) {
				t.Skip("host denied test rename")
			}
			if v != (Profile{}) || !errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrDurabilityUncertain) {
				t.Fatal(v, e)
			}
			if _, e = s.GetProfile(p.ID); !errors.Is(e, ErrCorrupt) {
				t.Fatal("unconfirmed store still authoritative", e)
			}
			if _, e = s.CreateGroup("must not publish"); !errors.Is(e, ErrCorrupt) {
				t.Fatal(e)
			}
			src, candidate := c.SourceDirectory(), c.Directory()
			if kind == "root detached" {
				src = filepath.Join(root+".moved", browserData, p.DataDirID)
				candidate = filepath.Join(root+".moved", browserData, c.DataDirID())
			}
			if kind == "candidate directory replaced" {
				candidate += ".moved"
			}
			if string(content(t, filepath.Join(src, fixtureName))) != "original" || string(content(t, filepath.Join(candidate, fixtureName))) != "copied backup" {
				t.Fatal("original or copied data lost")
			}
		})
	}
}
func TestProfileGenerationValidatorCannotPublishOntoDetachedVisibleRoot(t *testing.T) {
	s, root, p, c := prepared(t)
	before := content(t, filepath.Join(root, stateName))
	got, e := s.CommitGeneration(c, func(string) error {
		if e := os.Rename(root, root+".moved"); e != nil {
			return e
		}
		if e := os.Mkdir(root, 0700); e != nil {
			return e
		}
		return nil
	})
	if runtime.GOOS == "windows" && errors.Is(e, ErrCandidateValidation) {
		t.Skip("host denied test root rename")
	}
	if got != (Profile{}) || !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal(got, e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root+".moved", stateName))) {
		t.Fatal("validator detach published")
	}
	if string(content(t, filepath.Join(root+".moved", browserData, p.DataDirID, fixtureName))) != "original" {
		t.Fatal("source lost")
	}
}
func TestProfileManagedDataIdentityAndBatchProofCount(t *testing.T) {
	s, _ := fresh(t)
	var rows []Profile
	for i := 0; i < 32; i++ {
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		rows = append(rows, p)
	}
	checks := 0
	s.onStateProof = func() { checks++ }
	paths, e := s.PrepareDataDirs(rows)
	if e != nil || len(paths) != len(rows) || checks != 2 {
		t.Fatalf("batch paths %d hashes %d error %v", len(paths), checks, e)
	}
	p := rows[0]
	dir := paths[p.ID]
	held, e := os.OpenRoot(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer held.Close()
	// Ordinary browser directory changes do not invalidate identity.
	marker(t, dir, "new local browser content")
	if e = s.CheckDataDirIdentity(p.ID, p.Revision, held); e != nil {
		t.Fatal(e)
	}
	renameSynthetic(t, dir, dir+".moved")
	if e = os.Mkdir(dir, 0700); e != nil {
		t.Fatal(e)
	}
	if e = s.CheckDataDirIdentity(p.ID, p.Revision, held); !errors.Is(e, ErrCorrupt) {
		t.Fatal("detached source accepted", e)
	}
	if got, e := s.PrepareDataDir(p.ID, p.Revision); got != "" || !errors.Is(e, ErrCorrupt) {
		t.Fatal(got, e)
	}
	if got, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p)); got != nil || !errors.Is(e, ErrCorrupt) {
		t.Fatal(got, e)
	}
	checks = 0
	rows[1].Revision++ // stale
	paths, e = s.PrepareDataDirs(rows)
	if e != nil || len(paths) != len(rows)-2 || paths[p.ID] != "" || paths[rows[1].ID] != "" || checks != 2 {
		t.Fatalf("batch did not isolate bad paths: %d hashes %d error %v", len(paths), checks, e)
	}
	if string(content(t, filepath.Join(dir+".moved", fixtureName))) != "new local browser content" {
		t.Fatal("detached source lost")
	}
}
func TestProfileParentSyncFailureAndMissingLockDoNotReinitialize(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "preview")
	for i := 0; i < 2; i++ {
		injected := errors.New("parent flush failure")
		if got, e := openWithParentSync(root, func(*os.Root, string) error { return injected }); got != nil || !errors.Is(e, injected) {
			t.Fatal(got, e)
		}
		entries, e := os.ReadDir(root)
		if e != nil || len(entries) != 0 {
			t.Fatal("initial metadata published before parent sync", entries, e)
		}
	}
	s, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	before := content(t, filepath.Join(root, stateName))
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	if e = os.Remove(filepath.Join(root, lockName)); e != nil {
		t.Fatal(e)
	}
	if got, e := Open(root); got != nil || !errors.Is(e, ErrCorrupt) {
		t.Fatal("missing lock silently recreated", got, e)
	}
	if _, e = os.Lstat(filepath.Join(root, lockName)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal(e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("state rewritten")
	}
	if _, e = os.Stat(filepath.Join(root, browserData, p.DataDirID)); e != nil {
		t.Fatal(e)
	}
}

func TestCandidateCopyMustUseExactHeldGeneration(t *testing.T) {
	s, _, p, c := prepared(t)
	held, e := os.OpenRoot(c.Directory())
	if e != nil {
		t.Fatal(e)
	}
	defer held.Close()
	if e = s.CheckGenerationDirectory(c, held); e != nil {
		t.Fatal(e)
	}
	wrong, e := os.OpenRoot(c.SourceDirectory())
	if e != nil {
		t.Fatal(e)
	}
	defer wrong.Close()
	if e = s.CheckGenerationDirectory(c, wrong); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal("source accepted as copy destination", e)
	}
	renameSynthetic(t, c.Directory(), c.Directory()+".moved")
	if e = os.Mkdir(c.Directory(), 0700); e != nil {
		t.Fatal(e)
	}
	if e = s.CheckGenerationDirectory(c, held); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal("detached candidate admitted", e)
	}
	replacement, e := os.OpenRoot(c.Directory())
	if e != nil {
		t.Fatal(e)
	}
	defer replacement.Close()
	if e = s.CheckGenerationDirectory(c, replacement); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal("replacement candidate admitted", e)
	}
	if e = s.CheckDataDirIdentity(p.ID, p.Revision, wrong); e != nil {
		t.Fatal("source lost", e)
	}
}
