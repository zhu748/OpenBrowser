package profiledb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func reviewedProfileFixture(name string) ReviewedProfileImport {
	d := simple()
	d.Name = name
	return ReviewedProfileImport{SourceKey: strings.Repeat("a", 64), SourceSHA256: strings.Repeat("b", 64), PlanSHA256: strings.Repeat("c", 64), SourceRow: "-8", ReviewSHA256: strings.Repeat("d", 64), TargetTreeSHA256: strings.Repeat("e", 64), Draft: d}
}
func expectProfileImportPublication(t *testing.T, r ProfileImportResult, e error) {
	t.Helper()
	if runtime.GOOS == "windows" {
		if !errors.Is(e, ErrDurabilityUncertain) {
			t.Fatal("Windows visibility receipt must not assert directory flush", e)
		}
	} else if e != nil {
		t.Fatal(e)
	}
	if r.Status != ProfileImportCreated || r.PreviouslyImported || !r.ExactSource || !idPattern.MatchString(r.TargetProfileID) {
		t.Fatal("incorrect creation receipt", r)
	}
}

func TestReviewedProfileImportAtomicNewEmptyAndHistoricReplay(t *testing.T) {
	s, root := fresh(t)
	g, e := s.CreateGroup("Current target group")
	if e != nil {
		t.Fatal(e)
	}
	d := reviewedProfileFixture("Old display name (reviewed)")
	d.Draft.GroupID = g.ID
	d.TargetGroupRevision = g.Revision
	if r, ok, e := s.InspectReviewedProfileImport(d.SourceKey, d.SourceSHA256, d.PlanSHA256, d.SourceRow); e != nil || ok || r != (ProfileImportResult{}) {
		t.Fatal("fresh source already present", e)
	}
	r, e := s.ApplyReviewedProfileImportContext(t.Context(), d)
	expectProfileImportPublication(t, r, e)
	p, e := s.GetProfile(r.TargetProfileID)
	if e != nil || p.ProfileDraft != d.Draft || p.Revision != 1 || p.Archived || p.Favorite || p.Remark != "" || bool(p.OpenBlankPage) || p.ID == p.DataDirID {
		t.Fatal("unexpected new profile", p, e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	files, e := os.ReadDir(dir)
	if e != nil || len(files) != 0 {
		t.Fatal("import allocated nonempty payload", e)
	}
	proof, ok := s.state.ProfileImports[d.SourceKey]
	if !ok || proof.TargetProfileID != p.ID || proof.InitialDataDirID != p.DataDirID || proof.InitialDraftSHA256 != profileImportDraftSHA(d.Draft) || proof.TargetTreeSHA256 != d.TargetTreeSHA256 || proof.ReviewSHA256 != d.ReviewSHA256 {
		t.Fatal("atomic receipt missing or inconsistent")
	}
	if got, e := s.GetGroup(g.ID); e != nil || got != g {
		t.Fatal("target group metadata changed", e)
	}
	state := filepath.Join(root, stateName)
	before := content(t, state)
	prev, e := s.ApplyReviewedProfileImportContext(t.Context(), d)
	if e != nil || prev.Status != ProfileImportPresentUnchanged || !prev.PreviouslyImported || !prev.ExactSource || prev.TargetProfileID != p.ID || !bytes.Equal(before, content(t, state)) {
		t.Fatal("exact replay wrote data or wrong receipt", prev, e)
	}
	// A later frozen source presenting same old ID but different snapshot,
	// plan and row stays reserved. Do not mislabel new source as imported.
	cross := d
	cross.SourceSHA256 = strings.Repeat("1", 64)
	cross.PlanSHA256 = strings.Repeat("2", 64)
	cross.SourceRow = "9"
	cross.ReviewSHA256 = strings.Repeat("3", 64)
	cross.Draft.Name = "Another snapshot name"
	prev, e = s.ApplyReviewedProfileImportContext(t.Context(), cross)
	if e != nil || !prev.PreviouslyImported || prev.ExactSource || prev.Status != ProfileImportPresentUnchanged || prev.SourceSHA256 != d.SourceSHA256 || prev.PlanSHA256 != d.PlanSHA256 || prev.SourceRow != d.SourceRow || !bytes.Equal(before, content(t, state)) {
		t.Fatal("cross-snapshot replay wrote data", prev, e)
	}
	renamed := p.ProfileDraft
	renamed.Name = "Changed local name"
	p, e = s.UpdateProfile(p.ID, p.Revision, renamed)
	if e != nil {
		t.Fatal(e)
	}
	prev, ok, e = s.InspectReviewedProfileImport(d.SourceKey, d.SourceSHA256, d.PlanSHA256, d.SourceRow)
	if e != nil || !ok || prev.Status != ProfileImportModified {
		t.Fatal("rename misclassified", prev, e)
	}
	archived, e := s.SetProfileArchived(t.Context(), p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	prev, e = s.ApplyReviewedProfileImportContext(t.Context(), cross)
	if e != nil || prev.Status != ProfileImportArchived || !prev.PreviouslyImported {
		t.Fatal("archive replay resurrected row", prev, e)
	}
	p, e = s.SetProfileArchived(t.Context(), archived.ID, archived.Revision, false)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.DeleteProfile(p.ID, p.Revision); e != nil {
		t.Fatal(e)
	}
	before = content(t, state)
	if bytes.Contains(before, []byte(d.Draft.Name)) || bytes.Contains(before, []byte(renamed.Name)) {
		t.Fatal("deleted profile name retained in ledger")
	}
	if e := s.Close(); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	prev, e = reopened.ApplyReviewedProfileImportContext(t.Context(), cross)
	if e != nil || prev.Status != ProfileImportMissing || !prev.PreviouslyImported || prev.ExactSource || prev.TargetProfileID != p.ID || !bytes.Equal(before, content(t, state)) {
		t.Fatal("deleted source reimport attempted", prev, e)
	}
	if rows, e := reopened.ListProfiles(); e != nil || len(rows) != 0 {
		t.Fatal("deleted profile recreated", e)
	}
	if entries, e := os.ReadDir(reopened.DataRoot()); e != nil || len(entries) != 1 || entries[0].Name() != filepath.Base(dir) {
		t.Fatal("duplicate or removed browser-data directory", e)
	}
	// Group staging must not reuse a retired import profile ID.
	batch := ReviewedGroupBatch{SourceSHA256: strings.Repeat("7", 64), PlanSHA256: strings.Repeat("8", 64), ManifestSHA256: strings.Repeat("9", 64), Groups: []GroupImportDraft{{ID: p.ID, Name: "Different group"}}}
	if _, e := reopened.ApplyReviewedGroupBatchContext(t.Context(), batch); !errors.Is(e, ErrGroupImportConflict) {
		t.Fatal("historical profile ID reused by group stage", e)
	}
}

func TestReviewedProfileImportInvalidAndNameConflictBeforeAllocation(t *testing.T) {
	s, root := fresh(t)
	g, e := s.CreateGroup("Target")
	if e != nil {
		t.Fatal(e)
	}
	activeDraft := simple()
	activeDraft.Name = "Café"
	active, e := s.CreateProfile(activeDraft)
	if e != nil {
		t.Fatal(e)
	}
	archivedDraft := simple()
	archivedDraft.Name = "Archived label"
	archived, e := s.CreateProfile(archivedDraft)
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.SetProfileArchived(t.Context(), archived.ID, archived.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	before := content(t, filepath.Join(root, stateName))
	dirs, e := os.ReadDir(s.DataRoot())
	if e != nil {
		t.Fatal(e)
	}
	base := reviewedProfileFixture("Fresh distinct profile")
	for _, name := range []string{"  CAFE\u0301 ", "ARCHIVED LABEL"} {
		d := base
		d.Draft.Name = name
		if r, e := s.ApplyReviewedProfileImportContext(t.Context(), d); !errors.Is(e, ErrProfileImportConflict) || r != (ProfileImportResult{}) {
			t.Fatal("name collision not refused", e)
		}
	}
	for _, edit := range []func(*ReviewedProfileImport){func(d *ReviewedProfileImport) { d.SourceRow = "00" }, func(d *ReviewedProfileImport) { d.SourceRow = "+8" }, func(d *ReviewedProfileImport) { d.SourceRow = "-0" }, func(d *ReviewedProfileImport) { d.SourceRow = " 8" }, func(d *ReviewedProfileImport) { d.SourceKey = "raw legacy ID" }, func(d *ReviewedProfileImport) { d.TargetTreeSHA256 = "bad" }, func(d *ReviewedProfileImport) { d.ReviewSHA256 = "" }, func(d *ReviewedProfileImport) { d.TargetGroupRevision = 1 }, func(d *ReviewedProfileImport) { d.Draft.GroupID = g.ID }, func(d *ReviewedProfileImport) { d.Draft.KernelDigest = "invalid" }} {
		d := base
		edit(&d)
		if r, e := s.ApplyReviewedProfileImportContext(t.Context(), d); !errors.Is(e, ErrInvalid) || r != (ProfileImportResult{}) {
			t.Fatal("invalid import accepted", d.SourceRow, e)
		}
	}
	d := base
	d.Draft.GroupID = g.ID
	d.TargetGroupRevision = g.Revision + 1
	if r, e := s.ApplyReviewedProfileImportContext(t.Context(), d); !errors.Is(e, ErrStale) || r != (ProfileImportResult{}) {
		t.Fatal("unreviewed changed target group accepted", e)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if r, e := s.ApplyReviewedProfileImportContext(ctx, base); !errors.Is(e, context.Canceled) || r != (ProfileImportResult{}) {
		t.Fatal("canceled import accepted", e)
	}
	if len(s.state.ProfileImports) != 0 || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("invalid request changed catalog")
	}
	after, e := os.ReadDir(s.DataRoot())
	if e != nil || len(after) != len(dirs) {
		t.Fatal("invalid request allocated native directory", e)
	}
	if actual, e := s.GetProfile(active.ID); e != nil || actual != active {
		t.Fatal("changed existing profile", e)
	}
}

func TestReviewedProfileImportConcurrentSourceAndStrictLedger(t *testing.T) {
	s, root := fresh(t)
	first := reviewedProfileFixture("First request")
	second := first
	second.Draft.Name = "Second request"
	second.SourceSHA256 = strings.Repeat("1", 64)
	var wg sync.WaitGroup
	results := make(chan ProfileImportResult, 2)
	errs := make(chan error, 2)
	for _, d := range []ReviewedProfileImport{first, second} {
		wg.Add(1)
		go func(d ReviewedProfileImport) {
			defer wg.Done()
			r, e := s.ApplyReviewedProfileImportContext(t.Context(), d)
			results <- r
			errs <- e
		}(d)
	}
	wg.Wait()
	close(results)
	close(errs)
	created, prior := 0, 0
	var id string
	for e := range errs {
		if e != nil && !errors.Is(e, ErrDurabilityUncertain) {
			t.Fatal(e)
		}
	}
	for r := range results {
		if id == "" {
			id = r.TargetProfileID
		}
		if id != r.TargetProfileID {
			t.Fatal("two separate profile IDs allocated")
		}
		if r.Status == ProfileImportCreated {
			created++
		} else if r.Status == ProfileImportPresentUnchanged && r.PreviouslyImported {
			prior++
		} else {
			t.Fatal(r)
		}
	}
	if created != 1 || prior != 1 || len(s.state.ProfileImports) != 1 || len(s.state.Profiles) != 1 {
		t.Fatal("same source applied more than once", created, prior)
	}
	raw := content(t, filepath.Join(root, stateName))
	if _, e := decodeState(raw); e != nil {
		t.Fatal(e)
	}
	var state map[string]json.RawMessage
	if e := json.Unmarshal(raw, &state); e != nil {
		t.Fatal(e)
	}
	for _, invalid := range []string{"null", "{}", `{"bad":{}}`} {
		var edited map[string]json.RawMessage
		_ = json.Unmarshal(raw, &edited)
		edited["profileImports"] = json.RawMessage(invalid)
		b, _ := json.Marshal(edited)
		if _, e := decodeState(b); !errors.Is(e, ErrCorrupt) {
			t.Fatal("malformed ledger accepted", invalid, e)
		}
	}
	var entries map[string]map[string]json.RawMessage
	if e := json.Unmarshal(state["profileImports"], &entries); e != nil {
		t.Fatal(e)
	}
	for _, edit := range []func(map[string]json.RawMessage){func(p map[string]json.RawMessage) { delete(p, "targetGroupRevision") }, func(p map[string]json.RawMessage) { p["targetGroupRevision"] = json.RawMessage("null") }, func(p map[string]json.RawMessage) { p["sourceRow"] = json.RawMessage(`"-0"`) }, func(p map[string]json.RawMessage) {
		p["initialDraftSHA256"] = json.RawMessage(`"` + strings.Repeat("f", 64) + `"`)
	}, func(p map[string]json.RawMessage) { p["extra"] = json.RawMessage("1") }} {
		var clone map[string]map[string]json.RawMessage
		_ = json.Unmarshal(state["profileImports"], &clone)
		edit(clone[first.SourceKey])
		b, _ := json.Marshal(clone)
		var outer map[string]json.RawMessage
		_ = json.Unmarshal(raw, &outer)
		outer["profileImports"] = b
		corrupt, _ := json.Marshal(outer)
		if _, e := decodeState(corrupt); !errors.Is(e, ErrCorrupt) {
			t.Fatal("malformed profile proof accepted", e)
		}
	}
}

func TestReviewedProfileImportPublicationAndEmptyDirectoryBoundaries(t *testing.T) {
	t.Run("canceled before publish", func(t *testing.T) {
		s, root := fresh(t)
		if _, e := s.CreateGroup("Existing"); e != nil {
			t.Fatal(e)
		}
		before := content(t, filepath.Join(root, stateName))
		d := reviewedProfileFixture("Canceled")
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		s.beforePublish = func(*Store, string) error { cancel(); return nil }
		if r, e := s.ApplyReviewedProfileImportContext(ctx, d); !errors.Is(e, context.Canceled) || r != (ProfileImportResult{}) {
			t.Fatal("canceled publication returned receipt", e)
		}
		if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) || len(s.state.Profiles) != 0 || len(s.state.ProfileImports) != 0 {
			t.Fatal("partial canceled publication")
		}
	})
	t.Run("nonempty allocated data refused before publish", func(t *testing.T) {
		s, root := fresh(t)
		if _, e := s.CreateGroup("Existing"); e != nil {
			t.Fatal(e)
		}
		before := content(t, filepath.Join(root, stateName))
		d := reviewedProfileFixture("Reject data")
		s.beforePublish = func(s *Store, _ string) error {
			entries, e := os.ReadDir(s.DataRoot())
			if e != nil {
				return e
			}
			if len(entries) != 1 {
				return errors.New("unexpected allocation")
			}
			return os.WriteFile(filepath.Join(s.DataRoot(), entries[0].Name(), "unexpected-private"), []byte("preserve"), 0600)
		}
		if r, e := s.ApplyReviewedProfileImportContext(t.Context(), d); !errors.Is(e, ErrCorrupt) || r != (ProfileImportResult{}) {
			t.Fatal("nonempty import committed", e)
		}
		if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) || len(s.state.ProfileImports) != 0 {
			t.Fatal("unexpected partial metadata")
		}
		entries, e := os.ReadDir(s.DataRoot())
		if e != nil || len(entries) != 1 || string(content(t, filepath.Join(s.DataRoot(), entries[0].Name(), "unexpected-private"))) != "preserve" {
			t.Fatal("unpublished unknown payload deleted", e)
		}
	})
	t.Run("confirmed visibility with durability unconfirmed", func(t *testing.T) {
		s, root := fresh(t)
		d := reviewedProfileFixture("Visible")
		syncOriginal := s.syncDirectory
		s.syncDirectory = func(r *os.Root, name string) error {
			if r == s.root {
				return errors.New("synthetic directory flush failure")
			}
			return syncOriginal(r, name)
		}
		result, e := s.ApplyReviewedProfileImportContext(t.Context(), d)
		if !errors.Is(e, ErrDurabilityUncertain) || result.Status != ProfileImportCreated {
			t.Fatal("confirmed publication lost receipt", result, e)
		}
		prev, found, e := s.InspectReviewedProfileImport(d.SourceKey, d.SourceSHA256, d.PlanSHA256, d.SourceRow)
		if e != nil || !found || prev.TargetProfileID != result.TargetProfileID {
			t.Fatal("atomic proof not visible", e)
		}
		if e := s.Close(); e != nil {
			t.Fatal(e)
		}
		again, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		defer again.Close()
		prev, e = again.ApplyReviewedProfileImportContext(t.Context(), d)
		if e != nil || prev.Status != ProfileImportPresentUnchanged || !prev.PreviouslyImported {
			t.Fatal("reopen duplicated visible publication", e)
		}
	})
	t.Run("unconfirmed publication cannot claim creation", func(t *testing.T) {
		s, root := fresh(t)
		d := reviewedProfileFixture("Uncertain")
		original := s.syncDirectory
		s.syncDirectory = func(r *os.Root, name string) error {
			if r == s.root {
				s.invalid = true
				return errors.New("invalidated identity")
			}
			return original(r, name)
		}
		if got, e := s.ApplyReviewedProfileImportContext(t.Context(), d); !errors.Is(e, ErrPublicationUnconfirmed) || got != (ProfileImportResult{}) {
			t.Fatal("unconfirmed publication claimed success", got, e)
		}
		if e := s.Close(); e != nil {
			t.Fatal(e)
		}
		again, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		defer again.Close()
		got, e := again.ApplyReviewedProfileImportContext(t.Context(), d)
		if e != nil || got.Status != ProfileImportPresentUnchanged || !got.PreviouslyImported {
			t.Fatal("reconciliation reimported source", got, e)
		}
	})
}
