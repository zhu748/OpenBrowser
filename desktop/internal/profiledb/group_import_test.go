package profiledb

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func groupImportVisible(e error) bool {
	if runtime.GOOS == "windows" {
		return errors.Is(e, ErrDurabilityUncertain)
	}
	return e == nil
}

func reviewedFixtureBatch() ReviewedGroupBatch {
	return ReviewedGroupBatch{SourceSHA256: strings.Repeat("1", 64), PlanSHA256: strings.Repeat("2", 64),
		ManifestSHA256: strings.Repeat("3", 64), Groups: []GroupImportDraft{
			{strings.Repeat("a", 32), "Synthetic imported A"},
			{strings.Repeat("b", 32), "Synthetic imported B"},
		}}
}

func TestReviewedGroupImportAtomicProofAndHistoricalReplay(t *testing.T) {
	ctx := context.Background()
	s, root := fresh(t)
	old, e := s.CreateGroup("Existing project")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = old.ID
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, dir, "unchanged synthetic browser file")
	batch := reviewedFixtureBatch()
	stateFile := filepath.Join(root, stateName)
	if bytes.Contains(content(t, stateFile), []byte("groupImports")) {
		t.Fatal("unused provenance changed legacy preview state schema")
	}
	r, e := s.ApplyReviewedGroupBatchContext(ctx, batch)
	if !groupImportVisible(e) || r.Created != 2 || r.PreviouslyApplied || len(r.Groups) != 2 ||
		r.Groups[0].Status != GroupImportCreated || r.Groups[1].Status != GroupImportCreated {
		t.Fatal(r, e)
	}
	before := content(t, stateFile)
	r, e = s.ApplyReviewedGroupBatchContext(ctx, batch)
	if e != nil || r.Created != 0 || !r.PreviouslyApplied || r.Groups[0].Status != GroupImportPresentUnchanged ||
		!bytes.Equal(before, content(t, stateFile)) {
		t.Fatal("proof retry wrote state or lacked receipt", r, e)
	}
	if got, e := s.GetGroup(old.ID); e != nil || got != old {
		t.Fatal("existing project changed", got, e)
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != p {
		t.Fatal("existing profile changed", got, e)
	}
	// Normal later edits, including archived profiles referencing a group,
	// must be retained. Proven replay cannot restore the old name or delete
	// or recreate a group that the user has deliberately removed.
	g, e := s.UpdateGroup(batch.Groups[0].ID, 1, "Renamed by test user")
	if e != nil {
		t.Fatal(e)
	}
	d.GroupID = g.ID
	q, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	archived, e := s.SetProfileArchived(ctx, q.ID, q.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.DeleteGroup(batch.Groups[1].ID, 1); e != nil {
		t.Fatal(e)
	}
	before = content(t, stateFile)
	if bytes.Contains(before, []byte("Synthetic imported B")) {
		t.Fatal("receipt retained deleted plaintext name")
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	r, e = reopened.ApplyReviewedGroupBatchContext(ctx, batch)
	if e != nil || !r.PreviouslyApplied || r.Created != 0 || r.Groups[0].Status != GroupImportModified ||
		r.Groups[1].Status != GroupImportMissing || !bytes.Equal(before, content(t, stateFile)) {
		t.Fatal("historical replay did not preserve current state", r, e)
	}
	if got, e := reopened.GetGroup(g.ID); e != nil || got != g {
		t.Fatal(got, e)
	}
	if got, e := reopened.GetProfile(archived.ID); e != nil || got != archived {
		t.Fatal(got, e)
	}
	if got, e := reopened.GetProfile(p.ID); e != nil || got != p ||
		string(content(t, filepath.Join(dir, fixtureName))) != "unchanged synthetic browser file" {
		t.Fatal("original profile/browser bytes changed", e)
	}
	mismatchingProof := batch
	mismatchingProof.Groups = []GroupImportDraft{{batch.Groups[0].ID, "Renamed by test user"}, batch.Groups[1]}
	if _, e = reopened.ApplyReviewedGroupBatchContext(ctx, mismatchingProof); !errors.Is(e, ErrGroupImportConflict) {
		t.Fatal("same manifest digest with different records acquired proven receipt", e)
	}
	different := batch
	different.ManifestSHA256 = strings.Repeat("4", 64)
	different.Groups = []GroupImportDraft{batch.Groups[1]}
	if _, e = reopened.ApplyReviewedGroupBatchContext(ctx, different); !errors.Is(e, ErrGroupImportConflict) {
		t.Fatal("different manifest could resurrect prior deleted ID", e)
	}
	if !bytes.Equal(before, content(t, stateFile)) {
		t.Fatal("different manifest changed state")
	}
}

func TestReviewedGroupImportPrevalidatesWholeBatchAndNoOverwrite(t *testing.T) {
	s, root := fresh(t)
	existing, e := s.CreateGroup("Existing project")
	if e != nil {
		t.Fatal(e)
	}
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	file := filepath.Join(root, stateName)
	before := content(t, file)
	markerRow := reviewedFixtureBatch().Groups[0]
	for _, attempt := range []struct {
		bad  GroupImportDraft
		want error
	}{
		{GroupImportDraft{existing.ID, existing.Name}, ErrGroupImportUnprovenExisting},
		{GroupImportDraft{existing.ID, "Another name"}, ErrGroupImportConflict},
		{GroupImportDraft{strings.Repeat("b", 32), "  EXISTING PROJECT  "}, ErrGroupImportConflict},
		{GroupImportDraft{p.ID, "Profile collision"}, ErrGroupImportConflict},
		{GroupImportDraft{p.DataDirID, "Data dir collision"}, ErrGroupImportConflict},
		{GroupImportDraft{strings.Repeat("b", 32), markerRow.Name}, ErrGroupImportConflict},
		{markerRow, ErrInvalid},
		{GroupImportDraft{"invalid", "Malformed"}, ErrInvalid},
	} {
		batch := reviewedFixtureBatch()
		batch.Groups = []GroupImportDraft{markerRow, attempt.bad}
		r, e := s.ApplyReviewedGroupBatchContext(context.Background(), batch)
		if !errors.Is(e, attempt.want) || r.Created != 0 || r.ManifestSHA256 != "" ||
			!bytes.Equal(before, content(t, file)) {
			t.Fatal("whole batch was not safely refused", attempt, r, e)
		}
		if _, e := s.GetGroup(markerRow.ID); !errors.Is(e, ErrNotFound) {
			t.Fatal("partially applied prefix before refusal", e)
		}
	}
}

func TestReviewedGroupImportPublicationBoundaries(t *testing.T) {
	t.Run("cancel-before-rename", func(t *testing.T) {
		s, root := fresh(t)
		path := filepath.Join(root, stateName)
		before := content(t, path)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		s.beforePublish = func(*Store, string) error { cancel(); return nil }
		r, e := s.ApplyReviewedGroupBatchContext(ctx, reviewedFixtureBatch())
		if !errors.Is(e, context.Canceled) || r.ManifestSHA256 != "" || !bytes.Equal(before, content(t, path)) {
			t.Fatal("canceled transaction published", r, e)
		}
	})
	t.Run("known-visible-flush-warning", func(t *testing.T) {
		s, root := fresh(t)
		batch := reviewedFixtureBatch()
		s.syncDirectory = func(*os.Root, string) error { return errors.New("synthetic directory flush uncertainty") }
		r, e := s.ApplyReviewedGroupBatchContext(context.Background(), batch)
		if !errors.Is(e, ErrDurabilityUncertain) || r.Created != 2 || r.PreviouslyApplied {
			t.Fatal("wrong known publication receipt", r, e)
		}
		before := content(t, filepath.Join(root, stateName))
		if e = s.Close(); e != nil {
			t.Fatal(e)
		}
		reopened, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		defer reopened.Close()
		r, e = reopened.ApplyReviewedGroupBatchContext(context.Background(), batch)
		if e != nil || !r.PreviouslyApplied || r.Created != 0 || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
			t.Fatal("known publication not reconciled", r, e)
		}
	})
	t.Run("publication-proof-failed", func(t *testing.T) {
		s, _ := fresh(t)
		s.syncDirectory = func(*os.Root, string) error { s.invalid = true; return errors.New("synthetic identity loss") }
		r, e := s.ApplyReviewedGroupBatchContext(context.Background(), reviewedFixtureBatch())
		if !errors.Is(e, ErrPublicationUnconfirmed) || r.ManifestSHA256 != "" || r.Created != 0 {
			t.Fatal("unconfirmed publication returned receipt", r, e)
		}
	})
}

func TestConcurrentExactReviewedBatchPublishesOnce(t *testing.T) {
	s, _ := fresh(t)
	b := reviewedFixtureBatch()
	ctx := context.Background()
	type result struct {
		r GroupImportResult
		e error
	}
	results := make(chan result, 2)
	ready := make(chan struct{})
	for i := 0; i < 2; i++ {
		go func() { <-ready; r, e := s.ApplyReviewedGroupBatchContext(ctx, b); results <- result{r, e} }()
	}
	close(ready)
	first, second := <-results, <-results
	valid := func(x result) bool {
		if x.r.PreviouslyApplied {
			return x.e == nil
		}
		return groupImportVisible(x.e)
	}
	if !valid(first) || !valid(second) || first.r.Created+second.r.Created != len(b.Groups) || first.r.PreviouslyApplied == second.r.PreviouslyApplied {
		t.Fatal("duplicate concurrent application", first, second)
	}
	gs, e := s.ListGroups()
	if e != nil || len(gs) != len(b.Groups) {
		t.Fatal("partial/duplicate groups", gs, e)
	}
}

func TestGroupImportLedgerAbsentOldFormatButMalformedExplicitRefused(t *testing.T) {
	base := []byte(`{"schema":2,"groups":{},"profiles":{},"retiredDataDirs":{}}`)
	s, e := decodeState(base)
	if e != nil || len(s.GroupImports) != 0 {
		t.Fatal("old schema-2 without receipt ledger refused", e)
	}
	for _, explicit := range []string{
		`null`, `{}`, `[]`,
		`{"` + strings.Repeat("a", 64) + `":{"sourceSHA256":"` + strings.Repeat("b", 64) + `","planSHA256":"` + strings.Repeat("c", 64) + `","groups":[]}}`,
		`{"` + strings.Repeat("a", 64) + `":{"sourceSHA256":"` + strings.Repeat("b", 64) + `","planSHA256":"` + strings.Repeat("c", 64) + `","groups":[{"id":"` + strings.Repeat("d", 32) + `","nameSHA256":"` + strings.Repeat("e", 64) + `","unknown":true}]}}`,
	} {
		body := append(bytes.Clone(base[:len(base)-1]), []byte(`,"groupImports":`+explicit+`}`)...)
		if _, e := decodeState(body); !errors.Is(e, ErrCorrupt) {
			t.Fatal("malformed explicit history normalized to no proof", e)
		}
	}
}
