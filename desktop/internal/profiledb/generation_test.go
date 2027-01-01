package profiledb

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func bumped(p Profile) KernelPin {
	return KernelPin{Family: p.Family, Version: "150.0.1", KernelDigest: strings.Repeat("b", 64)}
}

const fixtureName = "synthetic-marker"

func verifyMarker(want string) func(string) error {
	return func(dir string) error {
		data, e := os.ReadFile(filepath.Join(dir, fixtureName))
		if e != nil || string(data) != want {
			return errors.New("fixture payload incomplete")
		}
		return nil
	}
}
func verifyEmptyFixture(dir string) error {
	entries, e := os.ReadDir(dir)
	if e != nil || len(entries) != 0 {
		return errors.New("not an empty synthetic backup")
	}
	return nil
}
func marker(t *testing.T, dir, value string) {
	t.Helper()
	if e := os.WriteFile(filepath.Join(dir, fixtureName), []byte(value), 0600); e != nil {
		t.Fatal(e)
	}
}
func prepared(t *testing.T) (*Store, string, Profile, *GenerationCandidate) {
	t.Helper()
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, dir, "original")
	c, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	marker(t, c.Directory(), "copied backup")
	return s, root, p, c
}

func TestCopyOnWriteGenerationAndRollbackPersistWholePin(t *testing.T) {
	s, root, p, c := prepared(t)
	before := content(t, filepath.Join(root, stateName))
	if c.ProfileID() != p.ID || c.SourceRevision() != p.Revision || c.TargetPin() != bumped(p) || filepath.Base(c.Directory()) != c.DataDirID() ||
		!idPattern.MatchString(c.DataDirID()) || filepath.Dir(c.Directory()) != s.DataRoot() || c.Directory() == c.SourceDirectory() {
		t.Fatal("invalid candidate allocation")
	}
	if runtime.GOOS != "windows" {
		if st, e := os.Stat(c.Directory()); e != nil || st.Mode().Perm()&0077 != 0 {
			t.Fatal("candidate not private", e)
		}
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != p {
		t.Fatal("staging changed active profile", got, e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("staging changed committed metadata")
	}
	v, e := s.CommitGeneration(c, verifyMarker("copied backup"))
	if e != nil {
		t.Fatal(e)
	}
	if v.Revision != p.Revision+1 || v.ProfileDraft.Pin() != bumped(p) || v.DataDirID != c.DataDirID() || !s.state.RetiredDataDirs[p.DataDirID] {
		t.Fatal(v)
	}
	if _, e = s.CommitGeneration(c, verifyMarker("copied backup")); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal("reused candidate", e)
	}
	if old := string(content(t, filepath.Join(c.SourceDirectory(), fixtureName))); old != "original" {
		t.Fatal("source changed", old)
	}
	// Rollback to an older pin still uses a third fresh candidate directory;
	// it cannot reactivate or overwrite the retired original data path.
	rollback, e := s.PrepareGeneration(v.ID, v.Revision, p.ProfileDraft.Pin())
	if e != nil {
		t.Fatal(e)
	}
	marker(t, rollback.Directory(), "restored from approved backup")
	restored, e := s.CommitGeneration(rollback, verifyMarker("restored from approved backup"))
	if e != nil {
		t.Fatal(e)
	}
	if restored.ProfileDraft.Pin() != p.ProfileDraft.Pin() || restored.DataDirID == p.DataDirID || restored.DataDirID == v.DataDirID ||
		restored.Revision != v.Revision+1 || !s.state.RetiredDataDirs[v.DataDirID] {
		t.Fatal(restored)
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	got, e := reopened.GetProfile(p.ID)
	if e != nil || got != restored {
		t.Fatal(got, e)
	}
	dir, e := reopened.PrepareDataDir(got.ID, got.Revision)
	if e != nil || dir != rollback.Directory() {
		t.Fatal(dir, e)
	}
	for path, want := range map[string]string{c.SourceDirectory(): "original", c.Directory(): "copied backup", dir: "restored from approved backup"} {
		if string(content(t, filepath.Join(path, fixtureName))) != want {
			t.Fatal("generation data lost")
		}
	}
}

func TestRejectInPlaceAndInvalidGenerationRequests(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	before := content(t, filepath.Join(root, stateName))
	d := p.ProfileDraft
	d.Version = "151.0"
	if _, e = s.UpdateProfile(p.ID, p.Revision, d); !errors.Is(e, ErrGenerationRequired) {
		t.Fatal(e)
	}
	if _, e = s.PrepareGeneration(p.ID, p.Revision+1, bumped(p)); !errors.Is(e, ErrStale) {
		t.Fatal(e)
	}
	if _, e = s.PrepareGeneration(p.ID, p.Revision, p.ProfileDraft.Pin()); !errors.Is(e, ErrGenerationUnchanged) {
		t.Fatal(e)
	}
	other := bumped(p)
	other.Family = Firefox
	if _, e = s.PrepareGeneration(p.ID, p.Revision, other); !errors.Is(e, ErrFamilyChange) {
		t.Fatal(e)
	}
	other = bumped(p)
	other.KernelDigest = "fake"
	if _, e = s.PrepareGeneration(p.ID, p.Revision, other); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("invalid request wrote state")
	}
	if dirs, e := os.ReadDir(s.DataRoot()); e != nil || len(dirs) != 1 {
		t.Fatal("invalid request reserved data", dirs, e)
	}
}

func TestGenerationCandidateStaleForeignAndSingleUse(t *testing.T) {
	s, root, p, c := prepared(t)
	if _, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p)); !errors.Is(e, ErrCandidatePending) {
		t.Fatal(e)
	}
	other, _ := fresh(t)
	if _, e := other.CommitGeneration(c, verifyMarker("copied backup")); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal(e)
	}
	other.DiscardGeneration(c)
	copyOfCapability := *c
	if _, e := s.CommitGeneration(&copyOfCapability, verifyMarker("copied backup")); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal("duplicate capability accepted", e)
	}
	d := p.ProfileDraft
	d.Name = "new revision"
	current, e := s.UpdateProfile(p.ID, p.Revision, d)
	if e != nil {
		t.Fatal(e)
	}
	before := content(t, filepath.Join(root, stateName))
	called := false
	if _, e = s.CommitGeneration(c, func(string) error { called = true; return nil }); !errors.Is(e, ErrStale) || called {
		t.Fatal("stale candidate validated or committed", e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("stale candidate changed metadata")
	}
	newC, e := s.PrepareGeneration(p.ID, current.Revision, bumped(p))
	if e != nil || newC.DataDirID() == c.DataDirID() {
		t.Fatal("orphan reused", e)
	}
	s.DiscardGeneration(newC)
	s.DiscardGeneration(newC)
	if _, e = s.CommitGeneration(newC, verifyEmptyFixture); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal(e)
	}
	if _, e = os.Stat(c.Directory()); e != nil {
		t.Fatal("stale candidate unexpectedly deleted")
	}
}

func TestGenerationValidationFailureAndDirectorySubstitution(t *testing.T) {
	s, root, p, c := prepared(t)
	before := content(t, filepath.Join(root, stateName))
	if _, e := s.CommitGeneration(c, nil); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal("nil verifier accepted", e)
	}
	c2, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.CommitGeneration(c2, verifyMarker("missing")); !errors.Is(e, ErrCandidateValidation) {
		t.Fatal("incomplete candidate accepted", e)
	}
	c3, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	// Validator may not move or replace the path. The store rechecks inode
	// after callback to refuse even a successful verification on stale path.
	v, e := s.CommitGeneration(c3, func(dir string) error {
		if e := os.Rename(dir, dir+".moved"); e != nil {
			return e
		}
		return os.Mkdir(dir, 0700)
	})
	if !errors.Is(e, ErrCandidateInvalid) || v.ID != "" {
		t.Fatal("replacement accepted", v, e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("failed validation changed metadata")
	}
	if string(content(t, filepath.Join(c.SourceDirectory(), fixtureName))) != "original" {
		t.Fatal("source modified")
	}
	if runtime.GOOS != "windows" {
		c4, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
		if e != nil {
			t.Fatal(e)
		}
		if e = os.Rename(c4.Directory(), c4.Directory()+".moved"); e != nil {
			t.Fatal(e)
		}
		if e = os.Symlink(c.SourceDirectory(), c4.Directory()); e != nil {
			t.Fatal(e)
		}
		if _, e = s.CommitGeneration(c4, verifyMarker("original")); !errors.Is(e, ErrCandidateInvalid) {
			t.Fatal("symlink accepted", e)
		}
	}
}

func TestGenerationAtomicReplacementFailure(t *testing.T) {
	s, root, p, c := prepared(t)
	before := content(t, filepath.Join(root, stateName))
	writeErr := errors.New("injected metadata replacement failure")
	s.replace = func(*Store, string) error { return writeErr }
	if _, e := s.CommitGeneration(c, verifyMarker("copied backup")); !errors.Is(e, writeErr) {
		t.Fatal(e)
	}
	actual, e := s.GetProfile(p.ID)
	if e != nil || actual != p || s.state.RetiredDataDirs[p.DataDirID] {
		t.Fatal(actual, e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("failed commit overwrote metadata")
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	actual, e = reopened.GetProfile(p.ID)
	if e != nil || actual != p {
		t.Fatal(actual, e)
	}
	if string(content(t, filepath.Join(c.SourceDirectory(), fixtureName))) != "original" ||
		string(content(t, filepath.Join(c.Directory(), fixtureName))) != "copied backup" {
		t.Fatal("failed publication removed data")
	}
}
func TestGenerationPostPublicationUncertainty(t *testing.T) {
	s, root, p, c := prepared(t)
	realSync := s.syncDirectory
	s.syncDirectory = func(r *os.Root, name string) error {
		if r == s.root && name == "." {
			return errors.New("injected metadata sync failure")
		}
		return realSync(r, name)
	}
	v, e := s.CommitGeneration(c, verifyMarker("copied backup"))
	if !errors.Is(e, ErrDurabilityUncertain) || v.Revision != p.Revision+1 || v.DataDirID != c.DataDirID() {
		t.Fatal(v, e)
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	actual, e := reopened.GetProfile(p.ID)
	if e != nil || actual != v || !reopened.state.RetiredDataDirs[p.DataDirID] {
		t.Fatal(actual, e)
	}
	if string(content(t, filepath.Join(c.SourceDirectory(), fixtureName))) != "original" {
		t.Fatal("old generation lost")
	}
}
func TestGenerationCrashBeforeCommitLeavesOriginalPointer(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, dir, "original")
	before := content(t, filepath.Join(root, stateName))
	s.Close()
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command(exe, "-test.run=^TestGenerationCrashHelper$")
	cmd.Env = append(os.Environ(), "OPENBROWSER_GENERATION_CRASH_ROOT="+root, "OPENBROWSER_GENERATION_CRASH_ID="+p.ID)
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("helper: %v %s", e, out)
	}
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	actual, e := reopened.GetProfile(p.ID)
	if e != nil || actual != p || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal(actual, e)
	}
	entries, e := os.ReadDir(reopened.DataRoot())
	if e != nil || len(entries) != 2 {
		t.Fatal(entries, e)
	}
	if string(content(t, filepath.Join(dir, fixtureName))) != "original" {
		t.Fatal("source damaged")
	}
	for _, ent := range entries {
		if ent.Name() != p.DataDirID {
			if string(content(t, filepath.Join(reopened.DataRoot(), ent.Name(), fixtureName))) != "unpublished candidate" {
				t.Fatal("unpublished candidate deleted")
			}
		}
	}
}
func TestGenerationCrashHelper(t *testing.T) {
	root := os.Getenv("OPENBROWSER_GENERATION_CRASH_ROOT")
	if root == "" {
		return
	}
	s, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	p, e := s.GetProfile(os.Getenv("OPENBROWSER_GENERATION_CRASH_ID"))
	if e != nil {
		t.Fatal(e)
	}
	c, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	marker(t, c.Directory(), "unpublished candidate")
	os.Exit(0) // simulated abrupt host exit before metadata commit
}

func TestGenerationDeleteRecreateCannotReusePinnedIdentity(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("directory deletion while handle open is host-dependent")
	}
	s, _ := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	c, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	if len(c.pinned) != 3 {
		t.Fatal("missing identity handles")
	}
	if e = os.Remove(c.Directory()); e != nil {
		t.Fatal(e)
	}
	if e = os.Mkdir(c.Directory(), 0700); e != nil {
		t.Fatal(e)
	}
	if _, e = s.CommitGeneration(c, verifyEmptyFixture); !errors.Is(e, ErrCandidateInvalid) {
		t.Fatal("substituted directory committed", e)
	}
	if len(c.pinned) != 0 {
		t.Fatal("consumed capability leaked handles")
	}
	c2, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	s.DiscardGeneration(c2)
	if len(c2.pinned) != 0 {
		t.Fatal("discard leaked directory handles")
	}
	c3, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	s.Close()
	if len(c3.pinned) != 0 {
		t.Fatal("close leaked directory handles")
	}
}
