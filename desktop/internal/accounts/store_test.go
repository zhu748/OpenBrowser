package accounts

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
	root := filepath.Join(t.TempDir(), "preview-accounts")
	s, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s.Close() })
	return s, root
}
func saved(t *testing.T, path string) []byte {
	t.Helper()
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func draft() AccountDraft {
	return AccountDraft{Label: "示例项目　甲", Platform: "本地测试平台", Remark: "用于展示的备注\n第二行\t不含凭据"}
}

func TestRoundTripStableRevisionAndMetadataOnly(t *testing.T) {
	s, root := fresh(t)
	d := draft()
	a, e := s.Create(d)
	if e != nil || a.AccountDraft != d || a.Revision != 1 || !idPattern.MatchString(a.ID) {
		t.Fatal(a, e)
	}
	if _, ok := timestamp(a.CreatedAt); !ok || a.CreatedAt != a.UpdatedAt {
		t.Fatal(a)
	}
	raw := saved(t, filepath.Join(root, stateName))
	var doc map[string]any
	if e = json.Unmarshal(raw, &doc); e != nil {
		t.Fatal(e)
	}
	rec := doc["records"].([]any)[0].(map[string]any)
	expected := []string{"id", "label", "platform", "remark", "revision", "createdAt", "updatedAt"}
	if len(rec) != len(expected) {
		t.Fatal("unexpected schema keys")
	}
	for _, key := range expected {
		if _, ok := rec[key]; !ok {
			t.Fatal(key)
		}
	}
	list, e := s.List()
	if e != nil || len(list) != 1 || list[0] != a {
		t.Fatal(list, e)
	}
	list[0].Label = "caller-side edits"
	original, e := s.Get(a.ID)
	if e != nil || original != a {
		t.Fatal(original, e)
	}
	noChange, e := s.Update(a.ID, a.Revision, d)
	if e != nil || noChange != a || !bytes.Equal(raw, saved(t, filepath.Join(root, stateName))) {
		t.Fatal("no-op changed disk", e)
	}
	d.Label = "重命名"
	d.Remark = "新备注"
	a2, e := s.Update(a.ID, a.Revision, d)
	if e != nil || a2.ID != a.ID || a2.Revision != 2 || a2.AccountDraft != d || a2.CreatedAt != a.CreatedAt {
		t.Fatal(a2, e)
	}
	if _, e = s.Update(a.ID, a.Revision, d); !errors.Is(e, ErrStale) {
		t.Fatal(e)
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	got, e := reopened.Get(a.ID)
	if e != nil || got != a2 {
		t.Fatal(got, e)
	}
	if runtime.GOOS != "windows" {
		for _, path := range []string{root, filepath.Join(root, stateName), filepath.Join(root, lockName)} {
			st, e := os.Stat(path)
			if e != nil || st.Mode().Perm()&0077 != 0 {
				t.Fatal("nonprivate catalog", e)
			}
		}
	}
}
func TestInvalidDraftNoStateOrRevisionChange(t *testing.T) {
	s, root := fresh(t)
	d := draft()
	a, e := s.Create(d)
	if e != nil {
		t.Fatal(e)
	}
	b := saved(t, filepath.Join(root, stateName))
	for _, bad := range []AccountDraft{
		{Label: " ", Platform: d.Platform}, {Label: d.Label, Platform: ""}, {Label: strings.Repeat("x", 101), Platform: d.Platform},
		{Label: "a\nb", Platform: d.Platform}, {Label: d.Label, Platform: "a\x00b"}, {Label: d.Label, Platform: "x\u202Ey"},
		{Label: d.Label, Platform: d.Platform, Remark: "bad\x01"}, {Label: d.Label, Platform: d.Platform, Remark: strings.Repeat("中", 2001)},
		{Label: string([]byte{0xff}), Platform: d.Platform},
		{Label: "person@example.invalid", Platform: d.Platform},
		{Label: d.Label, Platform: "https://example.invalid"},
		{Label: d.Label, Platform: "name@example.invalid"},
		{Label: d.Label, Platform: d.Platform, Remark: "See HTTPS://example.invalid"},
		{Label: d.Label, Platform: d.Platform, Remark: "mailto:example@example.invalid"},
	} {
		if _, e = s.Create(bad); !errors.Is(e, ErrInvalid) {
			t.Fatal("invalid create accepted", e)
		}
		if _, e = s.Update(a.ID, a.Revision, bad); !errors.Is(e, ErrInvalid) {
			t.Fatal("invalid update accepted", e)
		}
	}
	if _, e = s.Get("../unknown"); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if _, e = s.Get(strings.Repeat("0", 32)); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	if _, e = s.Update(a.ID, 0, d); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if !bytes.Equal(b, saved(t, filepath.Join(root, stateName))) {
		t.Fatal("invalid request wrote state")
	}
}
func TestConcurrentCreatesAndOptimisticRevision(t *testing.T) {
	s, root := fresh(t)
	const n = 32
	var wg sync.WaitGroup
	out := make(chan Account, n)
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a, e := s.Create(draft())
			if e != nil {
				errs <- e
			} else {
				out <- a
			}
		}()
	}
	wg.Wait()
	close(out)
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	ids := map[string]bool{}
	var a Account
	for r := range out {
		if ids[r.ID] {
			t.Fatal("duplicate ID")
		}
		ids[r.ID] = true
		a = r
	}
	if len(ids) != n {
		t.Fatal(len(ids))
	}
	results := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			d := a.AccountDraft
			d.Remark = fmt.Sprint("change", i)
			_, e := s.Update(a.ID, a.Revision, d)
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
		t.Fatal(winners)
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	list, e := reopened.List()
	if e != nil || len(list) != n {
		t.Fatal(len(list), e)
	}
	a2, e := reopened.Get(a.ID)
	if e != nil || a2.Revision != a.Revision+1 {
		t.Fatal(a2, e)
	}
}
func TestInterprocessLockAndAbruptExit(t *testing.T) {
	s, root := fresh(t)
	if other, e := Open(root); !errors.Is(e, ErrLocked) {
		if other != nil {
			other.Close()
		}
		t.Fatal(e)
	}
	prog, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command(prog, "-test.run=^TestAccountProcessHelper$")
	cmd.Env = append(os.Environ(), "OPENBROWSER_ACCOUNT_FIXTURE_MODE=locked", "OPENBROWSER_ACCOUNT_FIXTURE_ROOT="+root)
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("lock helper %v %s", e, out)
	}
	s.Close()
	cmd = exec.Command(prog, "-test.run=^TestAccountProcessHelper$")
	cmd.Env = append(os.Environ(), "OPENBROWSER_ACCOUNT_FIXTURE_MODE=abrupt", "OPENBROWSER_ACCOUNT_FIXTURE_ROOT="+root)
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("exit helper %v %s", e, out)
	}
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	rows, e := reopened.List()
	if e != nil || len(rows) != 1 || rows[0].AccountDraft != draft() {
		t.Fatal(rows, e)
	}
	if _, e = s.List(); !errors.Is(e, ErrClosed) {
		t.Fatal(e)
	}
}
func TestAccountProcessHelper(t *testing.T) {
	root := os.Getenv("OPENBROWSER_ACCOUNT_FIXTURE_ROOT")
	if root == "" {
		return
	}
	switch os.Getenv("OPENBROWSER_ACCOUNT_FIXTURE_MODE") {
	case "locked":
		if other, e := Open(root); !errors.Is(e, ErrLocked) {
			if other != nil {
				other.Close()
			}
			t.Fatal(e)
		}
	case "abrupt":
		s, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = s.Create(draft()); e != nil {
			t.Fatal(e)
		}
		os.Exit(0) // intentionally skip Close
	default:
		t.Fatal("unknown fixture mode")
	}
}

func TestReplacementFailureAndDurabilityUncertainty(t *testing.T) {
	s, root := fresh(t)
	p, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	raw := saved(t, filepath.Join(root, stateName))
	s.rename = func(*os.Root, string, string) error { return errors.New("synthetic atomic replace failure") }
	d := p.AccountDraft
	d.Remark = "uncommitted"
	if next, e := s.Update(p.ID, p.Revision, d); !errors.Is(e, ErrIO) || next.ID != "" {
		t.Fatal(next, e)
	}
	if !bytes.Equal(raw, saved(t, filepath.Join(root, stateName))) {
		t.Fatal("failed replace changed metadata")
	}
	if actual, e := s.Get(p.ID); e != nil || actual != p {
		t.Fatal(actual, e)
	}
	if _, e = os.Stat(filepath.Join(root, stageName)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("stage left after failure", e)
	}
	s.rename = func(r *os.Root, a, b string) error { return r.Rename(a, b) }
	s.sync = func(*os.Root) error { return errors.New("synthetic postpublish directory sync failure") }
	d.Remark = "published"
	v, e := s.Update(p.ID, p.Revision, d)
	if !errors.Is(e, ErrDurabilityUncertain) || v.Revision != p.Revision+1 {
		t.Fatal(v, e)
	}
	s.Close()
	other, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	actual, e := other.Get(p.ID)
	if e != nil || actual != v {
		t.Fatal(actual, e)
	}
}
func TestInterruptedStageDoesNotReplayOrInitializeLostMain(t *testing.T) {
	s, root := fresh(t)
	a, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	old := saved(t, filepath.Join(root, stateName))
	s.Close()
	pending := filepath.Join(root, stageName)
	if e = os.WriteFile(pending, []byte("{partial"), 0600); e != nil {
		t.Fatal(e)
	}
	other, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = os.Stat(pending); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("private orphan stage retained", e)
	}
	if got, e := other.Get(a.ID); e != nil || got != a {
		t.Fatal(got, e)
	}
	other.Close()
	if !bytes.Equal(old, saved(t, filepath.Join(root, stateName))) {
		t.Fatal("pending replayed")
	}
	// Main missing but recovery evidence remains: never initialize empty.
	if e = os.Remove(filepath.Join(root, stateName)); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(pending, old, 0600); e != nil {
		t.Fatal(e)
	}
	if wrong, e := Open(root); !errors.Is(e, ErrCorrupt) {
		if wrong != nil {
			wrong.Close()
		}
		t.Fatal(e)
	}
	if !bytes.Equal(old, saved(t, pending)) {
		t.Fatal("recovery evidence lost")
	}
}

func TestRefuseUnknownFieldsDuplicatesAndUnidentifiedRoot(t *testing.T) {
	legacy := filepath.Join(t.TempDir(), "alleged-preview")
	if e := os.Mkdir(legacy, 0700); e != nil {
		t.Fatal(e)
	}
	legacyFile := filepath.Join(legacy, "platform-accounts.enc")
	if e := os.WriteFile(legacyFile, []byte("opaque fixture"), 0600); e != nil {
		t.Fatal(e)
	}
	if s, e := Open(legacy); !errors.Is(e, ErrCorrupt) {
		if s != nil {
			s.Close()
		}
		t.Fatal(e)
	}
	if names, e := os.ReadDir(legacy); e != nil || len(names) != 1 || names[0].Name() != "platform-accounts.enc" {
		t.Fatal("legacy root touched", names, e)
	}
	s, root := fresh(t)
	if _, e := s.Create(draft()); e != nil {
		t.Fatal(e)
	}
	s.Close()
	path := filepath.Join(root, stateName)
	valid := saved(t, path)
	var p snapshot
	if e := json.Unmarshal(valid, &p); e != nil {
		t.Fatal(e)
	}
	p.Records = append(p.Records, p.Records[0])
	duplicateID, _ := json.Marshal(p)
	cases := [][]byte{
		[]byte("{"), append([]byte(" "), valid...),
		bytes.Replace(valid, []byte(`"schema":1`), []byte(`"schema":2`), 1),
		bytes.Replace(valid, []byte(`"schema":1`), []byte(`"Schema":1,"schema":1`), 1),
		bytes.Replace(valid, []byte(`"label":`), []byte(`"password":"synthetic_not_allowed","label":`), 1),
		bytes.Replace(valid, []byte(`"label":`), []byte(`"label":"duplicate","label":`), 1),
		duplicateID,
	}
	for _, bad := range cases {
		if e := os.WriteFile(path, bad, 0600); e != nil {
			t.Fatal(e)
		}
		if other, e := Open(root); !errors.Is(e, ErrCorrupt) {
			if other != nil {
				other.Close()
			}
			t.Fatal("corrupt state accepted", e)
		}
		if !bytes.Equal(bad, saved(t, path)) {
			t.Fatal("corrupt state changed")
		}
	}
	if e := os.WriteFile(path, valid, 0600); e != nil {
		t.Fatal(e)
	}
	other, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	// Store re-reads the actual snapshot before every operation.
	if e = os.WriteFile(path, []byte("{"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = other.List(); !errors.Is(e, ErrCorrupt) {
		t.Fatal(e)
	}
	if _, e = other.Create(draft()); !errors.Is(e, ErrCorrupt) {
		t.Fatal(e)
	}
	if string(saved(t, path)) != "{" {
		t.Fatal("damaged live snapshot overwritten")
	}
	other.Close()
}

func TestRefuseAliasAndNonprivateCatalog(t *testing.T) {
	s, root := fresh(t)
	s.Close()
	path := filepath.Join(root, stateName)
	link := filepath.Join(t.TempDir(), "state-linked")
	if e := os.Link(path, link); e != nil {
		t.Fatal("fixture hard link", e)
	}
	if wrong, e := Open(root); !errors.Is(e, ErrCorrupt) {
		if wrong != nil {
			wrong.Close()
		}
		t.Fatal("hardlinked snapshot accepted", e)
	}
	if e := os.Remove(link); e != nil {
		t.Fatal(e)
	}
	if runtime.GOOS != "windows" {
		if e := os.Chmod(path, 0644); e != nil {
			t.Fatal(e)
		}
		if wrong, e := Open(root); !errors.Is(e, ErrCorrupt) {
			if wrong != nil {
				wrong.Close()
			}
			t.Fatal("public file accepted", e)
		}
		os.Chmod(path, 0600)
		if e := os.Chmod(root, 0755); e != nil {
			t.Fatal(e)
		}
		if wrong, e := Open(root); !errors.Is(e, ErrInvalid) {
			if wrong != nil {
				wrong.Close()
			}
			t.Fatal("public root accepted", e)
		}
		os.Chmod(root, 0700)
		linkDir := filepath.Join(filepath.Dir(root), "alias")
		if e := os.Symlink(root, linkDir); e != nil {
			t.Fatal(e)
		}
		if wrong, e := Open(linkDir); !errors.Is(e, ErrInvalid) {
			if wrong != nil {
				wrong.Close()
			}
			t.Fatal("symlink root accepted", e)
		}
	}
	other, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	// The original directory remains pinned by its handle, but a changed
	// visible path is not permission to continue writing to a moved root.
	if runtime.GOOS != "windows" {
		if e = os.Rename(root, root+".old"); e != nil {
			t.Fatal(e)
		}
		if e = os.Mkdir(root, 0700); e != nil {
			t.Fatal(e)
		}
		if _, e = other.Create(draft()); !errors.Is(e, ErrCorrupt) {
			t.Fatal("substituted root accepted", e)
		}
		if en, e := os.ReadDir(root); e != nil || len(en) != 0 {
			t.Fatal("new directory modified", en, e)
		}
	}
}

func TestPriorFileEditAndStagingSubstitutionRefused(t *testing.T) {
	s, root := fresh(t)
	a, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	state, proof, e := s.read()
	if e != nil {
		t.Fatal(e)
	}
	// Simulate an external writer that disregards the cooperating lock.
	// Even a syntactically valid replacement cannot be silently overwritten.
	changed := state
	changed.Records = append([]Account(nil), state.Records...)
	changed.Records[0].Remark = "external revision"
	changed.Records[0].Revision++
	external, e := json.Marshal(changed)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(root, stateName), external, 0600); e != nil {
		t.Fatal(e)
	}
	state.Records[0].Remark = "stale write"
	state.Records[0].Revision++
	if published, e := s.write(state, &proof); published || !errors.Is(e, ErrCorrupt) {
		t.Fatal(published, e)
	}
	if !bytes.Equal(external, saved(t, filepath.Join(root, stateName))) {
		t.Fatal("new primary overwritten")
	}
	val, e := s.Get(a.ID)
	if e != nil || val.Remark != "external revision" {
		t.Fatal(val, e)
	}
	// Same-size stage tampering must be rejected, not just inode/size checked.
	p := filepath.Join(root, stageName)
	if e = os.WriteFile(p, []byte("first"), 0600); e != nil {
		t.Fatal(e)
	}
	i, e := os.Lstat(p)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(p, []byte("other"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = s.verifyStage(i, []byte("first")); !errors.Is(e, ErrCorrupt) {
		t.Fatal("tampered stage accepted", e)
	}
	if string(saved(t, p)) != "other" {
		t.Fatal("stage content changed")
	}
}
func TestPendingHardLinkPreservedAndForeignLockRefused(t *testing.T) {
	s, root := fresh(t)
	a, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	s.Close()
	outside := filepath.Join(t.TempDir(), "foreign")
	if e = os.WriteFile(outside, []byte("foreign fixture"), 0600); e != nil {
		t.Fatal(e)
	}
	pending := filepath.Join(root, stageName)
	if e = os.Link(outside, pending); e != nil {
		t.Fatal(e)
	}
	if wrong, e := Open(root); !errors.Is(e, ErrCorrupt) {
		if wrong != nil {
			wrong.Close()
		}
		t.Fatal("hardlinked pending accepted", e)
	}
	if string(saved(t, outside)) != "foreign fixture" || string(saved(t, pending)) != "foreign fixture" {
		t.Fatal("foreign file changed")
	}
	os.Remove(pending)
	other, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	if got, e := other.Get(a.ID); e != nil || got != a {
		t.Fatal(got, e)
	}
	if runtime.GOOS != "windows" {
		lock := filepath.Join(root, lockName)
		if e = os.Rename(lock, filepath.Join(filepath.Dir(root), "moved-lock")); e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(lock, []byte("replacement"), 0600); e != nil {
			t.Fatal(e)
		}
		before := saved(t, filepath.Join(root, stateName))
		if _, e = other.Create(draft()); !errors.Is(e, ErrCorrupt) {
			t.Fatal("replaced lock accepted", e)
		}
		if !bytes.Equal(before, saved(t, filepath.Join(root, stateName))) {
			t.Fatal("foreign lock permitted mutation")
		}
	}
}
func TestCapacityAndRevisionLimit(t *testing.T) {
	s, root := fresh(t)
	p, proof, e := s.read()
	if e != nil {
		t.Fatal(e)
	}
	// Create a fully synthetic at-capacity snapshot efficiently rather than
	// timing 5,000 unrelated full-snapshot writes.
	for i := 0; i < maxRecords; i++ {
		p.Records = append(p.Records, Account{ID: fmt.Sprintf("%032x", i+1), AccountDraft: draft(),
			Revision: 1, CreatedAt: "2026-01-01T00:00:00Z", UpdatedAt: "2026-01-01T00:00:00Z"})
	}
	p.Records[0].Revision = maxRevision
	if published, e := s.write(p, &proof); !published || e != nil {
		t.Fatal(published, e)
	}
	before := saved(t, filepath.Join(root, stateName))
	if _, e = s.Create(draft()); !errors.Is(e, ErrCapacity) {
		t.Fatal("record limit ignored", e)
	}
	d := draft()
	d.Remark = "overflow"
	if _, e = s.Update(p.Records[0].ID, maxRevision, d); !errors.Is(e, ErrCapacity) {
		t.Fatal("revision overflow accepted", e)
	}
	if !bytes.Equal(before, saved(t, filepath.Join(root, stateName))) {
		t.Fatal("capacity refusal changed catalog")
	}
	p.Records = append(p.Records, p.Records[len(p.Records)-1])
	b, e := json.Marshal(p)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = decode(b); !errors.Is(e, ErrCorrupt) {
		t.Fatal("decoder exceeds bounded row count", e)
	}
}
