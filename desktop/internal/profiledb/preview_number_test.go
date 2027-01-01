package profiledb

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestPreviewNumbersSharedSequenceLifecycleAndReopen(t *testing.T) {
	s, root := fresh(t)
	first, e := s.CreateProfile(simple())
	if e != nil || first.PreviewNumber != 1 {
		t.Fatal(first, e)
	}
	source := reviewedProfileFixture("Independent imported metadata")
	r, e := s.ApplyReviewedProfileImportContext(t.Context(), source)
	expectProfileImportPublication(t, r, e)
	if r.PreviewNumber != 2 {
		t.Fatal(r)
	}
	imported, e := s.GetProfile(r.TargetProfileID)
	if e != nil || imported.PreviewNumber != 2 {
		t.Fatal(imported, e)
	}
	third, e := s.CreateProfile(simple())
	if e != nil || third.PreviewNumber != 3 {
		t.Fatal(third, e)
	}
	d := first.ProfileDraft
	d.Name = "Renamed"
	first, e = s.UpdateProfile(first.ID, first.Revision, d)
	if e != nil || first.PreviewNumber != 1 {
		t.Fatal(first, e)
	}
	first, e = s.SetProfileArchived(t.Context(), first.ID, first.Revision, true)
	if e != nil || first.PreviewNumber != 1 {
		t.Fatal(first, e)
	}
	first, e = s.SetProfileArchived(t.Context(), first.ID, first.Revision, false)
	if e != nil || first.PreviewNumber != 1 {
		t.Fatal(first, e)
	}
	for _, row := range []Profile{imported, third, first} {
		if e = s.DeleteProfile(row.ID, row.Revision); e != nil {
			t.Fatal(e)
		}
	}
	before := content(t, filepath.Join(root, stateName))
	replay, e := s.ApplyReviewedProfileImportContext(t.Context(), source)
	if e != nil || replay.PreviewNumber != 2 || replay.Status != ProfileImportMissing || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal(replay, e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	fourth, e := reopened.CreateProfile(simple())
	if e != nil || fourth.PreviewNumber != 4 {
		t.Fatal(fourth, e)
	}
	if replay, found, e := reopened.InspectReviewedProfileImport(source.SourceKey, source.SourceSHA256, source.PlanSHA256, source.SourceRow); e != nil || !found || replay.PreviewNumber != 2 || replay.Status != ProfileImportMissing {
		t.Fatal(replay, e)
	}
	// Deleted imported numbers are permanently reserved in the same
	// history ledger; malformed duplication against a live row is refused.
	invalid := reopened.state.copy()
	proof := invalid.ProfileImports[source.SourceKey]
	proof.PreviewNumber = fourth.PreviewNumber
	invalid.ProfileImports[source.SourceKey] = proof
	encoded, err := json.Marshal(invalid)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = decodeState(encoded); !errors.Is(err, ErrCorrupt) {
		t.Fatal("duplicate historical number accepted", err)
	}
}

func TestPreviewNumbersOldRowsAndOldProofRemainUnknown(t *testing.T) {
	s, root := fresh(t)
	old, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	source := reviewedProfileFixture("Historic source")
	r, e := s.ApplyReviewedProfileImportContext(t.Context(), source)
	expectProfileImportPublication(t, r, e)
	// Construct a schema-2 snapshot as written before this feature from an
	// isolated synthetic store. Never edit any actual user catalog.
	legacy := s.state.copy()
	legacy.PreviewNumberHighWater = 0
	for id, row := range legacy.Profiles {
		row.PreviewNumber = 0
		legacy.Profiles[id] = row
	}
	proof := legacy.ProfileImports[source.SourceKey]
	proof.PreviewNumber = 0
	legacy.ProfileImports[source.SourceKey] = proof
	raw, e := json.Marshal(legacy)
	if e != nil {
		t.Fatal(e)
	}
	if bytes.Contains(raw, []byte("previewNumber")) {
		t.Fatal("unknown not omitted")
	}
	// A decoder with all previous fields, but not the new numbering
	// fields, reads the genuine old shape and fails on a new catalog.
	type oldProfile struct {
		ID string
		ProfileDraft
		DataDirID     string
		Revision      Revision
		Favorite      bool
		Remark        string
		Archived      bool
		OpenBlankPage BlankPagePreference
	}
	type oldSnapshot struct {
		Schema          int
		Groups          map[string]Group
		Profiles        map[string]oldProfile
		RetiredDataDirs map[string]bool
		ProfileImports  map[string]json.RawMessage
	}
	oldDecode := func(body []byte) error {
		decoder := json.NewDecoder(bytes.NewReader(body))
		decoder.DisallowUnknownFields()
		var old oldSnapshot
		return decoder.Decode(&old)
	}
	if e := oldDecode(raw); e != nil {
		t.Fatal("old decoder cannot read old shape", e)
	}
	if e := oldDecode(content(t, filepath.Join(root, stateName))); e == nil {
		t.Fatal("old decoder silently ignored numbering")
	}
	path := filepath.Join(root, stateName)
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(path, raw, 0600); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	if !bytes.Equal(raw, content(t, path)) {
		t.Fatal("open rewrote legacy metadata")
	}
	got, e := reopened.GetProfile(old.ID)
	if e != nil || got.PreviewNumber != 0 {
		t.Fatal(got, e)
	}
	d := got.ProfileDraft
	d.Name = "edited old"
	got, e = reopened.UpdateProfile(got.ID, got.Revision, d)
	if e != nil || got.PreviewNumber != 0 {
		t.Fatal(got, e)
	}
	prior, e := reopened.ApplyReviewedProfileImportContext(t.Context(), source)
	if e != nil || !prior.PreviouslyImported || prior.PreviewNumber != 0 {
		t.Fatal(prior, e)
	}
	created, e := reopened.CreateProfile(simple())
	if e != nil || created.PreviewNumber != 1 {
		t.Fatal(created, e)
	}
	for _, id := range []string{old.ID, r.TargetProfileID} {
		if p, e := reopened.GetProfile(id); e != nil || p.PreviewNumber != 0 {
			t.Fatal(p, e)
		}
	}
}

func TestPreviewNumbersConcurrentAllocationAndFailBeforePublication(t *testing.T) {
	s, root := fresh(t)
	before := content(t, filepath.Join(root, stateName))
	s.beforePublish = func(*Store, string) error { return errors.New("synthetic prepublication failure") }
	if p, e := s.CreateProfile(simple()); e == nil || p != (Profile{}) || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal(p, e)
	}
	s.beforePublish = nil
	const total = 18
	numbers := make(chan uint64, total)
	errs := make(chan error, total)
	var wg sync.WaitGroup
	for i := range total {
		wg.Go(func() {
			d := simple()
			d.Name = fmt.Sprintf("synthetic %d", i)
			p, e := s.CreateProfile(d)
			if e != nil {
				errs <- e
				return
			}
			numbers <- p.PreviewNumber
		})
	}
	wg.Wait()
	close(numbers)
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	seen := map[uint64]bool{}
	for n := range numbers {
		if n < 1 || n > total || seen[n] {
			t.Fatal(n)
		}
		seen[n] = true
	}
	if len(seen) != total || s.state.PreviewNumberHighWater != total {
		t.Fatal(seen)
	}
}

func TestPreviewNumbersGenerationRollbackPreservesNumber(t *testing.T) {
	s, _, p, c := prepared(t)
	v, e := s.CommitGeneration(c, verifyMarker("copied backup"))
	if e != nil || v.PreviewNumber != p.PreviewNumber || p.PreviewNumber != 1 {
		t.Fatal(v, e)
	}
	rollback, e := s.PrepareGeneration(v.ID, v.Revision, p.ProfileDraft.Pin())
	if e != nil {
		t.Fatal(e)
	}
	marker(t, rollback.Directory(), "restored synthetic backup")
	restored, e := s.CommitGeneration(rollback, verifyMarker("restored synthetic backup"))
	if e != nil || restored.PreviewNumber != p.PreviewNumber || s.state.PreviewNumberHighWater != 1 {
		t.Fatal(restored, e)
	}
}

func TestPreviewNumbersInvalidPersistedFieldsAndCapacity(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	q, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	raw := content(t, filepath.Join(root, stateName))
	for _, edit := range []struct{ old, replacement string }{
		{`"previewNumber":1`, `"previewNumber":0`},
		{`"previewNumber":1`, `"previewNumber":null`},
		{`"previewNumber":1`, `"previewNumber":"1"`},
		{`"previewNumber":1`, `"previewNumber":1.0`},
		{`"previewNumber":1`, `"previewNumber":1e0`},
		{`"previewNumber":1`, `"previewNumber":-1`},
		{`"previewNumber":1`, `"previewNumber":9007199254740992`},
		{`"previewNumber":1`, `"previewNumber":2`},
		{`"previewNumber":1`, `"PreviewNumber":1`},
		{`"previewNumber":1`, `"previewNumber":1,"PreviewNumber":1`},
		{`"previewNumberHighWater":2`, `"previewNumberHighWater":1`},
		{`"previewNumberHighWater":2`, `"previewNumberHighWater":null`},
		{`"previewNumberHighWater":2`, `"previewNumberHighWater":9007199254740992`},
		{`"previewNumberHighWater":2`, `"futureField":2`},
	} {
		b := bytes.Replace(raw, []byte(edit.old), []byte(edit.replacement), 1)
		if bytes.Equal(raw, b) {
			t.Fatal("fixture missing key", edit.old)
		}
		if _, e := decodeState(b); !errors.Is(e, ErrCorrupt) {
			t.Fatal("invalid number snapshot accepted", edit.replacement, e)
		}
	}
	// Shared commit guard independently refuses any renumbering, water
	// rewind, alteration from unknown, or bypass through new metadata paths.
	changed := s.state.copy()
	existing := changed.Profiles[p.ID]
	existing.PreviewNumber = 0
	changed.Profiles[p.ID] = existing
	if e = s.commit(changed, nil); !errors.Is(e, ErrInvalid) {
		t.Fatal("renumbered existing row", e)
	}
	changed = s.state.copy()
	changed.PreviewNumberHighWater++
	if e = s.commit(changed, nil); !errors.Is(e, ErrInvalid) {
		t.Fatal("increment without new row", e)
	}
	// A synthetic valid snapshot with an exhausted monotone mark refuses
	// allocation before it creates a private data directory.
	exhausted := s.state.copy()
	exhausted.PreviewNumberHighWater = maxRevisions
	body, e := json.Marshal(exhausted)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(root, stateName)
	if e = os.WriteFile(path, body, 0600); e != nil {
		t.Fatal(e)
	}
	again, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	if got, e := again.GetProfile(q.ID); e != nil || got.PreviewNumber != 2 {
		t.Fatal(got, e)
	}
	if _, e = again.CreateProfile(simple()); !errors.Is(e, ErrCapacity) {
		t.Fatal(e)
	}
	if _, e = again.ApplyReviewedProfileImportContext(t.Context(), reviewedProfileFixture("no capacity")); !errors.Is(e, ErrCapacity) {
		t.Fatal(e)
	}
	entries, e := os.ReadDir(again.DataRoot())
	if e != nil || len(entries) != 2 || !bytes.Equal(body, content(t, path)) {
		t.Fatal("capacity exhausted wrote state or directory", e)
	}
}

// A fully visible commit with failed durability consumes its number; an
// unconfirmed commit returns no number, then the actual state on explicit
// reopen governs the next allocation rather than reusing a guessed value.
func TestPreviewNumbersAmbiguousPublicationReconciliation(t *testing.T) {
	for _, unconfirmed := range []bool{false, true} {
		t.Run(fmt.Sprintf("unconfirmed=%t", unconfirmed), func(t *testing.T) {
			s, root := fresh(t)
			original := s.syncDirectory
			s.syncDirectory = func(r *os.Root, name string) error {
				if r == s.root {
					if unconfirmed {
						s.invalid = true
					}
					return errors.New("synthetic commit sync failure")
				}
				return original(r, name)
			}
			p, e := s.CreateProfile(simple())
			if unconfirmed {
				if !errors.Is(e, ErrPublicationUnconfirmed) || p != (Profile{}) {
					t.Fatal(p, e)
				}
			} else if !errors.Is(e, ErrDurabilityUncertain) || p.PreviewNumber != 1 {
				t.Fatal(p, e)
			}
			if e = s.Close(); e != nil {
				t.Fatal(e)
			}
			reopened, e := Open(root)
			if e != nil {
				t.Fatal(e)
			}
			defer reopened.Close()
			rows, e := reopened.ListProfiles()
			if e != nil || len(rows) != 1 || rows[0].PreviewNumber != 1 {
				t.Fatal(rows, e)
			}
			second, e := reopened.CreateProfile(simple())
			if e != nil || second.PreviewNumber != 2 {
				t.Fatal(second, e)
			}
		})
	}
}
