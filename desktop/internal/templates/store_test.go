package templates

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/browserconfig"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func draft() Draft {
	return Draft{Name: "Local test template", Remark: "Keep browser settings unchanged", Family: profiledb.Chromium, Version: "145.0.0.1", KernelDigest: strings.Repeat("a", 64), Preferences: browserconfig.Default()}
}
func firefoxDraft() Draft {
	d := draft()
	d.Family = profiledb.Firefox
	d.Version = "v159.0-beta.54"
	d.KernelDigest = strings.Repeat("b", 64)
	return d
}
func fresh(t *testing.T) (*Store, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "preview-templates")
	s, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s, dir
}
func body(t *testing.T, dir string) []byte {
	t.Helper()
	b, e := os.ReadFile(filepath.Join(dir, stateName))
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func put(t *testing.T, dir string, b []byte) {
	t.Helper()
	if e := os.WriteFile(filepath.Join(dir, stateName), b, 0600); e != nil {
		t.Fatal(e)
	}
}

func TestInertRoundTripAndExactReference(t *testing.T) {
	s, dir := fresh(t)
	rows, e := s.List()
	if e != nil || len(rows) != 0 || rows == nil {
		t.Fatal("nonempty initial catalog", e)
	}
	p, e := s.Create(draft())
	if e != nil || p.Draft != draft() || p.Revision != 1 || len(p.ID) != 32 || p.CreatedAt == "" || p.UpdatedAt != p.CreatedAt {
		t.Fatal(p, e)
	}
	f, e := s.Create(firefoxDraft())
	if e != nil {
		t.Fatal(e)
	}
	for _, tt := range []struct {
		p      Record
		kernel kernels.KernelID
	}{{p, kernels.FingerprintChromium}, {f, kernels.Camoucat}} {
		ref, e := tt.p.GenerationRef()
		if e != nil || ref.Kernel != tt.kernel || ref.SHA256 != tt.p.KernelDigest {
			t.Fatal("incorrect exact inventory reference", e)
		}
	}
	// A syntactically valid synthetic digest is only a reference: no
	// verification, installation, download or application is claimed.
	wire, e := json.Marshal(p)
	if e != nil {
		t.Fatal(e)
	}
	for _, key := range []string{"verified", "installed", "executable", "path", "userAgent", "credentials", "flags", "script", "url"} {
		if bytes.Contains(wire, []byte(`"`+key+`"`)) {
			t.Fatal("unsafe template field", key)
		}
	}
	all, e := s.List()
	if e != nil || len(all) != 2 || all[0].ID > all[1].ID {
		t.Fatal("not stable", e)
	}
	all[0].Name = "changed caller copy"
	cur, e := s.Get(all[0].ID)
	if e != nil || cur.Name == "changed caller copy" {
		t.Fatal("caller mutated store")
	}
	s.Close()
	s2, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s2.Close()
	if got, e := s2.Get(p.ID); e != nil || got != p {
		t.Fatal(got, e)
	}
	if got, e := s2.Get(f.ID); e != nil || got != f {
		t.Fatal(got, e)
	}
	if _, e = s2.Get(strings.Repeat("0", 32)); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	s2.Close()
	if _, e = s2.List(); !errors.Is(e, ErrClosed) {
		t.Fatal(e)
	}
}
func TestOptimisticUpdateSameFamily(t *testing.T) {
	s, dir := fresh(t)
	p, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	before := body(t, dir)
	got, e := s.Update(p.ID, p.Revision, draft())
	if e != nil || got != p || !bytes.Equal(before, body(t, dir)) {
		t.Fatal("no-op changed state", e)
	}
	got, e = s.Update(p.ID, p.Revision, firefoxDraft())
	if !errors.Is(e, ErrFamilyChange) || got != p || !bytes.Equal(before, body(t, dir)) {
		t.Fatal("family switch allowed", e)
	}
	d := draft()
	d.Name = "Next"
	d.Remark = "Owner selected another exact generation"
	d.Version = "145.0.0.2"
	d.KernelDigest = strings.Repeat("c", 64)
	next, e := s.Update(p.ID, p.Revision, d)
	if e != nil || next.Draft != d || next.ID != p.ID || next.Revision != 2 || next.CreatedAt != p.CreatedAt {
		t.Fatal(next, e)
	}
	after := body(t, dir)
	stale, e := s.Update(p.ID, p.Revision, draft())
	if !errors.Is(e, ErrStale) || stale != next || !bytes.Equal(after, body(t, dir)) {
		t.Fatal("stale update changed state", e)
	}
}
func TestUnsupportedAndInvalidDrafts(t *testing.T) {
	s, dir := fresh(t)
	before := body(t, dir)
	for _, mutate := range []func(*Draft){
		func(d *Draft) { d.Name = "" }, func(d *Draft) { d.Name = strings.Repeat("a", 121) },
		func(d *Draft) { d.Name = "https://user:pass@example.invalid" }, func(d *Draft) { d.Remark = "unexpected\x00value" },
		func(d *Draft) { d.Remark = strings.Repeat("界", 501) },
		func(d *Draft) { d.Family = "unknown" }, func(d *Draft) { d.Version = "latest" }, func(d *Draft) { d.Version = "v159.0-beta.54" },
		func(d *Draft) { d.Version = "145.0.0.1/../../file" }, func(d *Draft) { d.Version = "145.0.0.1-BETA" },
		func(d *Draft) { d.Version = strings.Repeat("1", 70) + ".0.0.1" }, func(d *Draft) { d.KernelDigest = strings.Repeat("A", 64) },
		func(d *Draft) { d.KernelDigest = strings.Repeat("a", 63) }, func(d *Draft) { d.Preferences.Schema = 0 },
		func(d *Draft) { d.Preferences.UILanguage = "custom" }, func(d *Draft) { d.Preferences.UITheme = "arbitrary-path" },
	} {
		d := draft()
		mutate(&d)
		if _, e := s.Create(d); !errors.Is(e, ErrInvalid) {
			t.Fatal("invalid draft accepted", e)
		}
	}
	for _, version := range []string{"159.0.0.1", "v159.0-alpha", "v159.0-devel.1", "v159.0-rc.-1", "v159.0.0.0.0"} {
		d := firefoxDraft()
		d.Version = version
		if _, e := s.Create(d); !errors.Is(e, ErrInvalid) {
			t.Fatal("invalid Gecko tag", version, e)
		}
	}
	for _, lang := range []string{"en", "ru", "zh-CN"} {
		d := draft()
		d.Preferences.UILanguage = lang
		if _, e := s.Create(d); !errors.Is(e, ErrUnsupportedPreference) {
			t.Fatal("unsupported language accepted", e)
		}
	}
	for _, theme := range []string{"dark", "light", "system"} {
		d := draft()
		d.Preferences.UITheme = theme
		if _, e := s.Create(d); !errors.Is(e, ErrUnsupportedPreference) {
			t.Fatal("unsupported theme accepted", e)
		}
	}
	if !bytes.Equal(before, body(t, dir)) {
		t.Fatal("invalid input modified state")
	}
}
func TestStrictDraftBoundary(t *testing.T) {
	b, e := json.Marshal(draft())
	if e != nil {
		t.Fatal(e)
	}
	if d, e := DecodeDraft(b); e != nil || d != draft() {
		t.Fatal(d, e)
	}
	for _, bad := range [][]byte{
		[]byte("null"), []byte("{}"), []byte("[]"), append(bytes.Clone(b), []byte("{}")...),
		bytes.Replace(b, []byte(`"name":"Local test template"`), []byte(`"name":"a","name":"b"`), 1),
		bytes.Replace(b, []byte(`"name":`), []byte(`"Name":`), 1),
		bytes.Replace(b, []byte(`"remark":"Keep browser settings unchanged"`), []byte(`"remark":null`), 1),
		bytes.Replace(b, []byte(`"name":`), []byte(`"password":"private","name":`), 1),
		bytes.Replace(b, []byte(`"name":`), []byte(`"steps":[],"name":`), 1),
		bytes.Replace(b, []byte(`"name":`), []byte(`"userAgent":"unrecognized","name":`), 1),
		bytes.Replace(b, []byte(`"schema":1`), []byte(`"schema":1,"flags":[]`), 1),
		bytes.Replace(b, []byte(`"schema":1`), []byte(`"schema":1,"schema":1`), 1),
		bytes.Repeat([]byte(" "), maxDraftJSON+1),
	} {
		if _, e := DecodeDraft(bad); !errors.Is(e, ErrInvalid) {
			t.Fatal("unsupported input accepted", e)
		}
	}
	unsupported := bytes.Replace(b, []byte(`"uiTheme":"unchanged"`), []byte(`"uiTheme":"dark"`), 1)
	if _, e := DecodeDraft(unsupported); !errors.Is(e, ErrUnsupportedPreference) {
		t.Fatal(e)
	}
}
func TestAtomicFailuresAndConcurrentWriters(t *testing.T) {
	s, dir := fresh(t)
	p, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	if _, e = Open(dir); !errors.Is(e, ErrLocked) {
		t.Fatal("duplicate catalog writer", e)
	}
	original := body(t, dir)
	d := draft()
	d.Name = "Candidate"
	rename := s.rename
	s.rename = func(*os.Root, string, string) error { return errors.New("synthetic rename error") }
	got, e := s.Update(p.ID, p.Revision, d)
	if !errors.Is(e, ErrIO) || got != p || !bytes.Equal(original, body(t, dir)) {
		t.Fatal("failed write changed state", e)
	}
	if _, e = os.Stat(filepath.Join(dir, stageName)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("stage remained after failure", e)
	}
	s.rename = rename
	syncDir := s.sync
	s.sync = func(*os.Root) error { return errors.New("synthetic fsync error") }
	got, e = s.Update(p.ID, p.Revision, d)
	if !errors.Is(e, ErrDurability) || got.Revision != 2 || got.Draft != d {
		t.Fatal("published update not returned", e)
	}
	if cur, e := s.Get(p.ID); e != nil || cur != got {
		t.Fatal("published update not visible", e)
	}
	s.sync = syncDir
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, name := range []string{"First", "Second"} {
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			d := draft()
			d.Name = name
			_, e := s.Update(p.ID, got.Revision, d)
			errs <- e
		}(name)
	}
	wg.Wait()
	close(errs)
	success, stale := 0, 0
	for e := range errs {
		if e == nil {
			success++
		} else if errors.Is(e, ErrStale) {
			stale++
		} else {
			t.Fatal(e)
		}
	}
	if success != 1 || stale != 1 {
		t.Fatal("revision race not serialized", success, stale)
	}
}
func TestUnknownCorruptAndInterruptedCatalog(t *testing.T) {
	unknown := filepath.Join(t.TempDir(), "unknown")
	if e := os.Mkdir(unknown, 0700); e != nil {
		t.Fatal(e)
	}
	legacy := filepath.Join(unknown, "legacy-template.json")
	if e := os.WriteFile(legacy, []byte("synthetic legacy (never parsed)"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := Open(unknown); !errors.Is(e, ErrCorrupt) {
		t.Fatal("unidentified directory opened", e)
	}
	if files, e := os.ReadDir(unknown); e != nil || len(files) != 1 {
		t.Fatal("legacy fixture changed", e)
	}
	s, dir := fresh(t)
	if _, e := s.Create(draft()); e != nil {
		t.Fatal(e)
	}
	original := body(t, dir)
	s.Close()
	stage := filepath.Join(dir, stageName)
	if e := os.WriteFile(stage, []byte("synthetic stage"), 0600); e != nil {
		t.Fatal(e)
	}
	for _, bad := range [][]byte{
		append(bytes.Clone(original), '\n'),
		bytes.Replace(original, []byte(`"schema":1`), []byte(`"schema":1,"schema":1`), 1),
		bytes.Replace(original, []byte(`"name":`), []byte(`"startupParam":"unexpected","name":`), 1),
		bytes.Replace(original, []byte(`"name":`), []byte(`"Name":`), 1),
		bytes.Replace(original, []byte(`"uiLanguage":"unchanged"`), []byte(`"uiLanguage":"en"`), 1),
		bytes.Replace(original, []byte(`"uiLanguage":"unchanged",`), nil, 1),
		[]byte(`{"schema":1,"records":null}`),
	} {
		put(t, dir, bad)
		if _, e := Open(dir); !errors.Is(e, ErrCorrupt) {
			t.Fatal("corrupt data accepted", e)
		}
		if !bytes.Equal(bad, body(t, dir)) {
			t.Fatal("corrupt data overwritten")
		}
		if b, e := os.ReadFile(stage); e != nil || string(b) != "synthetic stage" {
			t.Fatal("stage lost before safe recovery", e)
		}
	}
	put(t, dir, original)
	reopened, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	reopened.Close()
	if _, e = os.Stat(stage); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("interrupted stage replayed or retained", e)
	}
}
func TestBoundedSnapshot(t *testing.T) {
	oversize := []byte(`{"schema":1,"records":[` + strings.Repeat("{},", maxRecords) + `{}]}`)
	if _, e := decodeSnapshot(oversize); !errors.Is(e, ErrCorrupt) {
		t.Fatal("row cap not applied", e)
	}
	s, dir := fresh(t)
	s.Close()
	put(t, dir, bytes.Repeat([]byte(" "), maxStateSize+1))
	if _, e := Open(dir); !errors.Is(e, ErrCorrupt) {
		t.Fatal("size cap not applied", e)
	}
}

func TestExternalStateReplacementRefusesStalePublication(t *testing.T) {
	s, dir := fresh(t)
	if _, e := s.Create(draft()); e != nil {
		t.Fatal(e)
	}
	old, proof, e := s.read()
	if e != nil {
		t.Fatal(e)
	}
	next := old
	next.Records = append([]Record{}, old.Records...)
	next.Records[0].Name = "candidate"
	next.Records[0].Revision++
	changed := old
	changed.Records = append([]Record{}, old.Records...)
	changed.Records[0].Name = "outside change"
	changed.Records[0].Revision++
	wire, e := json.Marshal(changed)
	if e != nil {
		t.Fatal(e)
	}
	put(t, dir, wire)
	if published, e := s.write(next, &proof); published || !errors.Is(e, ErrCorrupt) {
		t.Fatal("stale snapshot overwritten", published, e)
	}
	if !bytes.Equal(wire, body(t, dir)) {
		t.Fatal("external state not preserved")
	}
	if _, e = os.Stat(filepath.Join(dir, stageName)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("owned stage not cleaned", e)
	}
}
func TestUnicodeTemplateMetadataParity(t *testing.T) {
	s, _ := fresh(t)
	d := draft()
	d.Name = "\u0085 Local \u0085"
	d.Remark = "\u2002Review\u0085"
	p, e := s.Create(d)
	if e != nil || p.Name != "Local" || p.Remark != "Review" {
		t.Fatal("Unicode whitespace not normalized", e)
	}
	for _, value := range []string{"before\u202eafter", "\uFEFFname", "name\uFEFF", "\u2066isolate", "\u061Ccontrol"} {
		for _, field := range []string{"name", "remark"} {
			d := draft()
			if field == "name" {
				d.Name = value
			} else {
				d.Remark = value
			}
			if _, e := s.Create(d); !errors.Is(e, ErrInvalid) {
				t.Fatal("BOM/bidi control accepted", field, e)
			}
		}
	}
}
