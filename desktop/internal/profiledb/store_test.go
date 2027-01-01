package profiledb

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func fresh(t *testing.T) (*Store, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "preview")
	s, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s.Close() })
	return s, dir
}
func content(t *testing.T, p string) []byte {
	t.Helper()
	b, e := os.ReadFile(p)
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func simple() ProfileDraft {
	return ProfileDraft{Name: "测试窗口", Family: Chromium, Version: "145.0.12.9", KernelDigest: strings.Repeat("a", 64)}
}

func TestRoundTripAndStableData(t *testing.T) {
	s, root := fresh(t)
	g, e := s.CreateGroup("主要项目")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = g.ID
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	if !strings.HasPrefix(dir, s.DataRoot()+string(filepath.Separator)) || filepath.Base(dir) != p.DataDirID {
		t.Fatal(dir)
	}
	if e = os.WriteFile(filepath.Join(dir, "fixture"), []byte("retained"), 0600); e != nil {
		t.Fatal(e)
	}
	if runtime.GOOS != "windows" {
		for _, f := range []string{root, dir, filepath.Join(root, stateName)} {
			i, e := os.Stat(f)
			if e != nil || i.Mode().Perm()&0077 != 0 {
				t.Fatalf("private permissions: %v %v", f, e)
			}
		}
	}
	before := content(t, filepath.Join(root, stateName))
	same, e := s.UpdateProfile(p.ID, p.Revision, d)
	if e != nil || same != p || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("no-op changed committed state", e)
	}
	d.Name = "改名"
	p2, e := s.UpdateProfile(p.ID, p.Revision, d)
	if e != nil || p2.Revision != p.Revision+1 || p2.DataDirID != p.DataDirID {
		t.Fatalf("%+v %v", p2, e)
	}
	if _, e = s.PrepareDataDir(p.ID, p.Revision); !errors.Is(e, ErrStale) {
		t.Fatal(e)
	}
	if _, e = s.UpdateGroup(g.ID, g.Revision, "新分组"); e != nil {
		t.Fatal(e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	s2, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer s2.Close()
	profiles, e := s2.ListProfiles()
	if e != nil || len(profiles) != 1 || profiles[0] != p2 {
		t.Fatal(profiles, e)
	}
	groups, e := s2.ListGroups()
	if e != nil || len(groups) != 1 || groups[0].Name != "新分组" || groups[0].Revision != g.Revision+1 {
		t.Fatal(groups, e)
	}
	dir2, e := s2.PrepareDataDir(p.ID, p2.Revision)
	if e != nil || dir2 != dir || string(content(t, filepath.Join(dir2, "fixture"))) != "retained" {
		t.Fatal(dir2, e)
	}
}

func TestRejectInvalidAndDeleteMetadataOnly(t *testing.T) {
	s, _ := fresh(t)
	if _, e := s.CreateGroup(" \t "); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	g, e := s.CreateGroup("A")
	if e != nil {
		t.Fatal(e)
	}
	for _, v := range []string{"", "latest", "../version1", "/tmp/v1", "v1..0", "v1/abc"} {
		d := simple()
		d.Version = v
		if _, e := s.CreateProfile(d); !errors.Is(e, ErrInvalid) {
			t.Fatal(v, e)
		}
	}
	d := simple()
	d.GroupID = strings.Repeat("0", 32)
	if _, e = s.CreateProfile(d); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	d.GroupID = g.ID
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.DeleteGroup(g.ID, g.Revision); !errors.Is(e, ErrGroupInUse) {
		t.Fatal(e)
	}
	d.Family = Firefox
	if _, e = s.UpdateProfile(p.ID, p.Revision, d); !errors.Is(e, ErrFamilyChange) {
		t.Fatal(e)
	}
	if e = s.DeleteProfile(p.ID, p.Revision+1); !errors.Is(e, ErrStale) {
		t.Fatal(e)
	}
	if e = s.DeleteProfile(p.ID, p.Revision); e != nil {
		t.Fatal(e)
	}
	if _, e = s.GetProfile(p.ID); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	if _, e = os.Stat(dir); e != nil {
		t.Fatal("data directory deleted", e)
	}
	if e = s.DeleteGroup(g.ID, g.Revision); e != nil {
		t.Fatal(e)
	}
	d.GroupID = ""
	p2, e := s.CreateProfile(d)
	if e != nil || p2.DataDirID == p.DataDirID || p2.ID == p.ID {
		t.Fatal(p2, e)
	}
}

func TestConcurrentCreateAndOptimisticLock(t *testing.T) {
	s, root := fresh(t)
	const n = 32
	var wg sync.WaitGroup
	out := make(chan Profile, n)
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			d := simple()
			d.Name = fmt.Sprint("P", i)
			p, e := s.CreateProfile(d)
			if e != nil {
				errs <- e
			} else {
				out <- p
			}
		}(i)
	}
	wg.Wait()
	close(out)
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	all := map[string]bool{}
	dirs := map[string]bool{}
	var p Profile
	for row := range out {
		if all[row.ID] || dirs[row.DataDirID] {
			t.Fatal("duplicate ID")
		}
		all[row.ID] = true
		dirs[row.DataDirID] = true
		p = row
	}
	if len(all) != n {
		t.Fatal(len(all))
	}
	results := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			d := p.ProfileDraft
			d.Name = fmt.Sprint("update", i)
			_, e := s.UpdateProfile(p.ID, p.Revision, d)
			results <- e
		}(i)
	}
	wg.Wait()
	close(results)
	winners := 0
	for e := range results {
		if e == nil {
			winners++
		} else if !errors.Is(e, ErrStale) {
			t.Fatal(e)
		}
	}
	if winners != 1 {
		t.Fatalf("%d successful writes", winners)
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	rows, e := reopened.ListProfiles()
	if e != nil || len(rows) != n {
		t.Fatal(len(rows), e)
	}
	changed, e := reopened.GetProfile(p.ID)
	if e != nil || changed.Revision != p.Revision+1 {
		t.Fatal(changed, e)
	}
}

func TestStoreLockAcrossProcesses(t *testing.T) {
	s, root := fresh(t)
	if other, e := Open(root); !errors.Is(e, ErrBusy) {
		if other != nil {
			other.Close()
		}
		t.Fatal(e)
	}
	prog, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command(prog, "-test.run=^TestLockHelper$")
	cmd.Env = append(os.Environ(), "OPENBROWSER_PROFILEDB_LOCK_FIXTURE="+root)
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("helper: %v %s", e, out)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	other, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	other.Close()
	if _, e = s.ListProfiles(); !errors.Is(e, ErrClosed) {
		t.Fatal(e)
	}
}
func TestLockHelper(t *testing.T) {
	if root := os.Getenv("OPENBROWSER_PROFILEDB_LOCK_FIXTURE"); root != "" {
		if s, e := Open(root); !errors.Is(e, ErrBusy) {
			if s != nil {
				s.Close()
			}
			t.Fatal(e)
		}
	}
}

func TestReplacementFailurePreservesState(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	before := content(t, filepath.Join(root, stateName))
	replacementError := errors.New("simulated replacement failure")
	s.replace = func(store *Store, stage string) error {
		if _, e := store.root.Lstat(stage); e != nil {
			t.Fatal("missing validated staging file", e)
		}
		return replacementError
	}
	d := p.ProfileDraft
	d.Name = "not committed"
	if next, e := s.UpdateProfile(p.ID, p.Revision, d); !errors.Is(e, replacementError) || next.ID != "" {
		t.Fatal(next, e)
	}
	current, e := s.GetProfile(p.ID)
	if e != nil || current != p {
		t.Fatal(current, e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("old snapshot overwritten")
	}
	entries, e := os.ReadDir(root)
	if e != nil {
		t.Fatal(e)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".preview-stage-") {
			t.Fatal("staging file leaked")
		}
	}
}
func TestPostPublicationFailureTruthful(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	s.syncDirectory = func(*os.Root, string) error { return errors.New("injected directory sync failure") }
	d := p.ProfileDraft
	d.Name = "published"
	p2, e := s.UpdateProfile(p.ID, p.Revision, d)
	if !errors.Is(e, ErrDurabilityUncertain) || p2.Revision != p.Revision+1 {
		t.Fatal(p2, e)
	}
	actual, e := s.GetProfile(p.ID)
	if e != nil || actual != p2 {
		t.Fatal(actual, e)
	}
	s.Close()
	other, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	actual, e = other.GetProfile(p.ID)
	if e != nil || actual != p2 {
		t.Fatal(actual, e)
	}
}

func TestRefuseUnidentifiedOrDamagedStore(t *testing.T) {
	legacy := t.TempDir()
	unused := filepath.Join(legacy, "openbrowser-engine.json")
	if e := os.WriteFile(unused, []byte("never touch"), 0600); e != nil {
		t.Fatal(e)
	}
	if s, e := Open(legacy); !errors.Is(e, ErrCorrupt) {
		if s != nil {
			s.Close()
		}
		t.Fatal(e)
	}
	entries, e := os.ReadDir(legacy)
	if e != nil || len(entries) != 1 || entries[0].Name() != "openbrowser-engine.json" || string(content(t, unused)) != "never touch" {
		t.Fatal("unidentified directory changed", entries, e)
	}
	s, root := fresh(t)
	if _, e = s.CreateProfile(simple()); e != nil {
		t.Fatal(e)
	}
	s.Close()
	file := filepath.Join(root, stateName)
	valid := content(t, file)
	var altered map[string]any
	if e = json.Unmarshal(valid, &altered); e != nil {
		t.Fatal(e)
	}
	altered["unexpected"] = "no"
	extra, _ := json.Marshal(altered)
	duplicate := append([]byte(`{"schema":1,`), valid[1:]...)
	foldDuplicate := append([]byte(`{"Schema":1,`), valid[1:]...)
	for _, body := range [][]byte{[]byte("{"), extra, duplicate, foldDuplicate} {
		if e = os.WriteFile(file, body, 0600); e != nil {
			t.Fatal(e)
		}
		if another, e := Open(root); !errors.Is(e, ErrCorrupt) {
			if another != nil {
				another.Close()
			}
			t.Fatal(e)
		}
		if !bytes.Equal(body, content(t, file)) {
			t.Fatal("damage was overwritten")
		}
	}
	if e = os.WriteFile(file, valid, 0600); e != nil {
		t.Fatal(e)
	}
	another, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	another.Close()
}

func TestMissingOrSubstitutedDataDirectory(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.Remove(dir); e != nil {
		t.Fatal(e)
	}
	if _, e = s.PrepareDataDir(p.ID, p.Revision); !errors.Is(e, ErrCorrupt) {
		t.Fatal(e)
	}
	if runtime.GOOS != "windows" {
		if e = os.Symlink(t.TempDir(), dir); e != nil {
			t.Fatal(e)
		}
		if _, e = s.PrepareDataDir(p.ID, p.Revision); !errors.Is(e, ErrCorrupt) {
			t.Fatal(e)
		}
	}
	s.Close()
	if another, e := Open(root); !errors.Is(e, ErrCorrupt) {
		if another != nil {
			another.Close()
		}
		t.Fatal(e)
	}
}

func TestGroupRevisionAndNoOp(t *testing.T) {
	s, root := fresh(t)
	g, e := s.CreateGroup("原分组")
	if e != nil {
		t.Fatal(e)
	}
	orig := content(t, filepath.Join(root, stateName))
	if g2, e := s.UpdateGroup(g.ID, g.Revision, g.Name); e != nil || g2 != g || !bytes.Equal(orig, content(t, filepath.Join(root, stateName))) {
		t.Fatal(g2, e)
	}
	g2, e := s.UpdateGroup(g.ID, g.Revision, "其他名称")
	if e != nil || g2.Revision != g.Revision+1 {
		t.Fatal(g2, e)
	}
	if _, e = s.UpdateGroup(g.ID, g.Revision, "旧版本"); !errors.Is(e, ErrStale) {
		t.Fatal(e)
	}
	if e = s.DeleteGroup(g.ID, g.Revision); !errors.Is(e, ErrStale) {
		t.Fatal(e)
	}
}
func TestLockReleasedOnProcessExitWithoutClose(t *testing.T) {
	_, root := fresh(t)
	// The parent owns the store now; stop it so child can be the sole holder.
	// Use a separate root to ensure it is initialized by the child.
	dir := filepath.Join(filepath.Dir(root), "child-preview")
	prog, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command(prog, "-test.run=^TestAbruptExitHelper$")
	cmd.Env = append(os.Environ(), "OPENBROWSER_PROFILEDB_EXIT_FIXTURE="+dir)
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("child: %v %s", e, out)
	}
	s, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	rows, e := s.ListProfiles()
	if e != nil || len(rows) != 1 || rows[0].Version != "145.0.12.9" {
		t.Fatal(rows, e)
	}
}
func TestAbruptExitHelper(t *testing.T) {
	if dir := os.Getenv("OPENBROWSER_PROFILEDB_EXIT_FIXTURE"); dir != "" {
		s, e := Open(dir)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = s.CreateProfile(simple()); e != nil {
			t.Fatal(e)
		}
		os.Exit(0) // intentionally do not call Close
	}
}

func TestKernelPinInvalidDigestLeavesStateAndDirectoriesUntouched(t *testing.T) {
	s, root := fresh(t)
	p, err := s.CreateProfile(simple())
	if err != nil {
		t.Fatal(err)
	}
	before := content(t, filepath.Join(root, stateName))
	for _, bad := range []string{"", strings.Repeat("a", 63), strings.Repeat("a", 65), strings.Repeat("A", 64), "sha256:" + strings.Repeat("a", 64), strings.Repeat("g", 64), strings.Repeat("0", 64) + " "} {
		d := p.ProfileDraft
		d.KernelDigest = bad
		if _, err := s.CreateProfile(d); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid creation digest accepted: %q: %v", bad, err)
		}
		d.Version = "150.3"
		if _, err := s.UpdateProfile(p.ID, p.Revision, d); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid update digest accepted: %q: %v", bad, err)
		}
		if _, err := s.PrepareGeneration(p.ID, p.Revision, d.Pin()); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid candidate digest accepted: %q: %v", bad, err)
		}
	}
	current, err := s.GetProfile(p.ID)
	if err != nil || current != p || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("invalid pin changed state", err)
	}
	entries, err := os.ReadDir(s.DataRoot())
	if err != nil || len(entries) != 1 {
		t.Fatal("invalid pin created isolated data directories", entries, err)
	}
}

func TestExplicitSameTagGenerationReplacementAndRename(t *testing.T) {
	s, root := fresh(t)
	p, err := s.CreateProfile(simple())
	if err != nil {
		t.Fatal(err)
	}
	// A separately verified release with the same tag is a different
	// generation, not an automatic upgrade. Make that edit explicitly.
	d := p.ProfileDraft
	d.KernelDigest = strings.Repeat("f", 64)
	if _, err = s.UpdateProfile(p.ID, p.Revision, d); !errors.Is(err, ErrGenerationRequired) {
		t.Fatal(err)
	}
	c, err := s.PrepareGeneration(p.ID, p.Revision, d.Pin())
	if err != nil {
		t.Fatal(err)
	}
	p2, err := s.CommitGeneration(c, verifyEmptyFixture)
	if err != nil || p2.Revision != p.Revision+1 || p2.Version != p.Version || p2.KernelDigest != d.KernelDigest || p2.DataDirID == p.DataDirID {
		t.Fatal(p2, err)
	}
	d = p2.ProfileDraft
	d.Name = "renamed"
	p3, err := s.UpdateProfile(p2.ID, p2.Revision, d)
	if err != nil || p3.Revision != p2.Revision+1 || p3.KernelDigest != p2.KernelDigest || p3.Version != p2.Version {
		t.Fatal(p3, err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	other, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	actual, err := other.GetProfile(p.ID)
	if err != nil || actual != p3 {
		t.Fatal(actual, err)
	}
}

func TestUnpinnedOrOldPreviewSchemaPreserved(t *testing.T) {
	s, root := fresh(t)
	p, err := s.CreateProfile(simple())
	if err != nil {
		t.Fatal(err)
	}
	dir, err := s.PrepareDataDir(p.ID, p.Revision)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "retained")
	if err = os.WriteFile(marker, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(root, stateName)
	valid := content(t, state)
	var old map[string]any
	if err = json.Unmarshal(valid, &old); err != nil {
		t.Fatal(err)
	}
	old["schema"] = 1
	v1, err := json.Marshal(old)
	if err != nil {
		t.Fatal(err)
	}
	old["schema"] = schemaVersion
	entry := old["profiles"].(map[string]any)[p.ID].(map[string]any)
	delete(entry, "kernelDigest")
	v2Missing, err := json.Marshal(old)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range [][]byte{v1, v2Missing} {
		if err = os.WriteFile(state, bad, 0600); err != nil {
			t.Fatal(err)
		}
		if other, err := Open(root); !errors.Is(err, ErrCorrupt) {
			if other != nil {
				other.Close()
			}
			t.Fatalf("unbound store opened: %v", err)
		}
		if !bytes.Equal(bad, content(t, state)) || string(content(t, marker)) != "preserve" {
			t.Fatal("incompatible schema overwritten")
		}
	}
	if err = os.WriteFile(state, valid, 0600); err != nil {
		t.Fatal(err)
	}
	other, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	actual, err := other.GetProfile(p.ID)
	if err != nil || actual != p {
		t.Fatal(actual, err)
	}
}
