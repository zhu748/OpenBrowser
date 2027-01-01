package settings

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
)

func openNew(t *testing.T) (*Store, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "settings")
	s, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() {
		if e := s.Close(); e != nil {
			t.Error(e)
		}
	})
	return s, dir
}
func TestPersistence(t *testing.T) {
	s, dir := openNew(t)
	p, e := s.Get()
	if e != nil || p != (Preferences{"system", "system", 1}) {
		t.Fatal(p, e)
	}
	p, e = s.Update(p.Revision, "dark", "zh-CN")
	if e != nil || p.Revision != 2 {
		t.Fatal(p, e)
	}
	path := filepath.Join(dir, stateName)
	before, e := os.Stat(path)
	if e != nil {
		t.Fatal(e)
	}
	if actual, e := s.Update(2, p.Theme, p.Locale); e != nil || actual != p {
		t.Fatal(actual, e)
	}
	after, e := os.Stat(path)
	if e != nil || !os.SameFile(before, after) {
		t.Fatal("no-op replaced the file", e)
	}
	if actual, e := s.Update(1, p.Theme, p.Locale); !errors.Is(e, ErrConflict) || actual != p {
		t.Fatal(actual, e)
	}
	for _, v := range [][2]string{{"auto", "en"}, {"dark", "EN"}, {"system", "ja"}, {"light", ""}, {"light", "en-US"}} {
		if got, e := s.Update(2, v[0], v[1]); !errors.Is(e, ErrInvalid) || got != p {
			t.Fatal(got, e)
		}
	}
	if _, e = Open(dir); !errors.Is(e, ErrBusy) {
		t.Fatal(e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Get(); !errors.Is(e, os.ErrClosed) {
		t.Fatal(e)
	}
	reopened, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	if actual, e := reopened.Get(); e != nil || actual != p {
		t.Fatal(actual, e)
	}
}
func TestParallelCAS(t *testing.T) {
	s, _ := openNew(t)
	var wg sync.WaitGroup
	out := make(chan error, 24)
	for i := 0; i < cap(out); i++ {
		wg.Go(func() { _, e := s.Update(1, "dark", "ru"); out <- e })
	}
	wg.Wait()
	close(out)
	wins := 0
	for e := range out {
		if e == nil {
			wins++
		} else if !errors.Is(e, ErrConflict) {
			t.Fatal(e)
		}
	}
	if wins != 1 {
		t.Fatal(wins)
	}
}
func TestRejectPartialOrAmbiguousSnapshots(t *testing.T) {
	s, dir := openNew(t)
	path := filepath.Join(dir, stateName)
	valid := `{"version":1,"revision":1,"theme":"dark","locale":"ru"}`
	for _, b := range [][]byte{
		nil, []byte(valid[:len(valid)-1]), []byte(valid + "null"), []byte(`{"Version":1,"revision":1,"theme":"dark","locale":"ru"}`),
		[]byte(`{"version":1,"revision":0,"theme":"dark","locale":"ru"}`), []byte(`{"version":2,"revision":1,"theme":"dark","locale":"ru"}`),
		[]byte(`{"version":1,"revision":9007199254740992,"theme":"dark","locale":"ru"}`),
		[]byte(`{"version":1,"revision":1,"theme":"light","theme":"dark","locale":"ru"}`),
		[]byte(`{"version":1,"revision":1,"theme":"dark","locale":null}`), []byte(`{"version":1,"revision":1,"theme":"dark"}`),
		[]byte(`{"version":1,"revision":"1","theme":"dark","locale":"ru"}`), []byte(valid[:len(valid)-1] + `,"profile":7}`),
		append([]byte(valid), bytes.Repeat([]byte(" "), maxBytes)...),
	} {
		if e := os.WriteFile(path, b, 0600); e != nil {
			t.Fatal(e)
		}
		if _, e := s.Get(); !errors.Is(e, ErrCorrupt) {
			t.Fatal("read accepted", string(b), e)
		}
		if _, e := s.Update(1, "light", "en"); !errors.Is(e, ErrCorrupt) {
			t.Fatal("write repaired corrupt file", e)
		}
		raw, e := os.ReadFile(path)
		if e != nil || !bytes.Equal(raw, b) {
			t.Fatal("corrupt settings modified", e)
		}
	}
	if e := s.Close(); e != nil {
		t.Fatal(e)
	}
	if _, e := Open(dir); !errors.Is(e, ErrCorrupt) {
		t.Fatal("reopen repaired invalid store", e)
	}
}
func TestUnknownAndIncompleteDirectories(t *testing.T) {
	if _, e := Open("."); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	for _, name := range []string{"Local State", lockName, stateName, stageName} {
		dir := filepath.Join(t.TempDir(), "settings")
		if e := os.Mkdir(dir, 0700); e != nil {
			t.Fatal(e)
		}
		path := filepath.Join(dir, name)
		if e := os.WriteFile(path, []byte("sentinel"), 0600); e != nil {
			t.Fatal(e)
		}
		if s, e := Open(dir); e == nil {
			s.Close()
			t.Fatal("accepted incomplete directory", name)
		}
		items, e := os.ReadDir(dir)
		if e != nil || len(items) != 1 {
			t.Fatal("modified unknown directory", name, e)
		}
		b, e := os.ReadFile(path)
		if e != nil || string(b) != "sentinel" {
			t.Fatal(name, e)
		}
	}
}
func TestLostSnapshotAndUncommittedStage(t *testing.T) {
	s, dir := openNew(t)
	stage := filepath.Join(dir, stageName)
	if e := os.WriteFile(stage, []byte("ignore me"), 0600); e != nil {
		t.Fatal(e)
	}
	before, e := os.ReadFile(filepath.Join(dir, stateName))
	if e != nil {
		t.Fatal(e)
	}
	got, e := s.Update(1, "dark", "ru")
	if e == nil || got.Revision != 1 {
		t.Fatal(got, e)
	}
	after, e := os.ReadFile(filepath.Join(dir, stateName))
	if e != nil || !bytes.Equal(before, after) {
		t.Fatal("failed publication modified snapshot", e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	r, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	if _, e = os.Stat(stage); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("did not discard obsolete stage", e)
	}
	p, e := r.Get()
	if e != nil || p.Theme != "system" || p.Revision != 1 {
		t.Fatal(p, e)
	}
	if e = os.Remove(filepath.Join(dir, stateName)); e != nil {
		t.Fatal(e)
	}
	if _, e = r.Update(1, "light", "ru"); !errors.Is(e, ErrCorrupt) {
		t.Fatal(e)
	}
	if e = r.Close(); e != nil {
		t.Fatal(e)
	}
	if _, e = Open(dir); !errors.Is(e, ErrCorrupt) {
		t.Fatal("reinitialized missing snapshot", e)
	}
}
func TestAtomicVisibility(t *testing.T) {
	s, dir := openNew(t)
	// Open from a separate pinned root: unlike os.Open on Windows,
	// os.Root.Open shares READ|WRITE|DELETE, allowing native replacement of
	// the directory entry while an observer holds the old snapshot open.
	r, e := os.OpenRoot(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	readRaw := func() (p Preferences, e error) {
		e = retrySharing(func() error {
			f, e := r.Open(stateName)
			if e != nil {
				return e
			}
			b, e := io.ReadAll(f)
			if e = errors.Join(e, f.Close()); e != nil {
				return e
			}
			p, e = decode(b)
			return e
		})
		return p, e
	}
	check := func(p Preferences) error {
		if p.Revision == 1 {
			if p.Theme != "system" || p.Locale != "system" {
				return fmt.Errorf("torn initial snapshot %+v", p)
			}
			return nil
		}
		if p.Locale != "ru" || ((p.Revision%2 == 0 && p.Theme != "dark") || (p.Revision%2 != 0 && p.Theme != "light")) {
			return fmt.Errorf("torn snapshot %+v", p)
		}
		return nil
	}
	started := make(chan error, 1)
	stop := make(chan struct{})
	errs := make(chan error, 1)
	var wg sync.WaitGroup
	wg.Go(func() {
		first, e := readRaw()
		if e == nil {
			e = check(first)
		}
		started <- e
		if e != nil {
			return
		}
		last := first.Revision
		for {
			select {
			case <-stop:
				return
			default:
			}
			p, e := readRaw()
			if e == nil {
				e = check(p)
			}
			if e != nil {
				errs <- e
				return
			}
			if p.Revision < last {
				errs <- fmt.Errorf("regressed visible revision: %d to %d", last, p.Revision)
				return
			}
			last = p.Revision
		}
	})
	defer func() {
		close(stop)
		wg.Wait()
		select {
		case e := <-errs:
			t.Error(e)
		default:
		}
	}()
	if e := <-started; e != nil {
		t.Fatal(e)
	}
	for rev := uint64(1); rev <= 40; rev++ {
		theme := "dark"
		if rev%2 == 0 {
			theme = "light"
		}
		if p, e := s.Update(rev, theme, "ru"); e != nil || p.Revision != rev+1 {
			t.Fatal(p, e)
		}
	}
	p, e := readRaw()
	if e != nil || p.Revision != 41 || p.Theme != "light" || p.Locale != "ru" {
		t.Fatal(p, e)
	}
}
func TestLockAcrossProcesses(t *testing.T) {
	const key = "OPENBROWSER_TEST_SETTINGS_LOCK_DIR"
	if dir := os.Getenv(key); dir != "" {
		if s, e := Open(dir); !errors.Is(e, ErrBusy) {
			if s != nil {
				s.Close()
			}
			t.Fatalf("second process did not observe lock: %v", e)
		}
		return
	}
	_, dir := openNew(t)
	c := exec.Command(os.Args[0], "-test.run=^TestLockAcrossProcesses$")
	c.Env = append(os.Environ(), key+"="+dir)
	if b, e := c.CombinedOutput(); e != nil {
		t.Fatal(e, string(b))
	}
}

func TestAllChoicesAndRevisionCeiling(t *testing.T) {
	s, dir := openNew(t)
	p, e := s.Get()
	if e != nil {
		t.Fatal(e)
	}
	for _, theme := range []string{"light", "dark", "system"} {
		for _, locale := range []string{"en", "zh-CN", "ru", "system"} {
			next, e := s.Update(p.Revision, theme, locale)
			if e != nil || next.Theme != theme || next.Locale != locale || next.Revision != p.Revision+1 {
				t.Fatal(next, e)
			}
			p = next
		}
	}
	b := []byte(`{"version":1,"revision":9007199254740991,"theme":"dark","locale":"ru"}`)
	if e = os.WriteFile(filepath.Join(dir, stateName), b, 0600); e != nil {
		t.Fatal(e)
	}
	if got, e := s.Update(maxRevision, "dark", "ru"); e != nil || got.Revision != maxRevision {
		t.Fatal(got, e)
	}
	if got, e := s.Update(maxRevision, "light", "en"); !errors.Is(e, ErrInvalid) || got.Revision != maxRevision {
		t.Fatal(got, e)
	}
}

func TestUnexpectedFileWhileOpen(t *testing.T) {
	s, dir := openNew(t)
	path := filepath.Join(dir, "Local State")
	if e := os.WriteFile(path, []byte("sentinel"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := s.Update(1, "dark", "en"); !errors.Is(e, ErrCorrupt) {
		t.Fatal(e)
	}
	b, e := os.ReadFile(path)
	if e != nil || string(b) != "sentinel" {
		t.Fatal(e)
	}
}
