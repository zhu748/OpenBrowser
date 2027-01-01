package legacymigration

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewedProfileCandidateExactActiveRowAndPrivateStableKey(t *testing.T) {
	ctx := context.Background()
	src := fixtureSnapshot(t, func(db *sql.DB) {
		insertPlanProfile(t, db, "Original-ID", "Review this only", "", 0, fixtureObject(t, "Original-ID", "Review this only", "", "chromium", "latest", false))
		insertPlanProfile(t, db, "opaque", "Opaque row", "", 0, []byte("OBS1"+privateSentinel))
		insertPlanProfile(t, db, "recycled", "Archived row", "", 1, fixtureObject(t, "recycled", "Archived row", "", "firefox", "128.0", true))
		insertPlanProfile(t, db, "wrong-family", "Unknown family", "", 0, fixtureObject(t, "wrong-family", "Unknown family", "", "webkit", "18.0", false))
		insertPlanProfile(t, db, "wrong-version", "Unknown version", "", 0, fixtureObject(t, "wrong-version", "Unknown version", "", "chromium", "../invalid", false))
		insertPlanProfile(t, db, "CaseID", "Case row", "", 0, fixtureObject(t, "CaseID", "Case row", "", "chromium", "150.0", false))
		insertPlanProfile(t, db, "caseid", "Other case row", "", 0, fixtureObject(t, "caseid", "Other case row", "", "chromium", "150.0", false))
	})
	plan, e := PlanFromSnapshot(ctx, src, true)
	if e != nil {
		t.Fatal(e)
	}
	var selected ProfilePlan
	for _, p := range plan.Profiles {
		if p.LegacyID == "Original-ID" {
			selected = p
			continue
		}
		called := false
		r, e := ReviewProfileCandidateWithCheck(ctx, src, plan.SourceSHA256, plan.PlanSHA256, p.SourceRow, p.LegacyID, func(ReviewedProfileCandidate) error { called = true; return nil })
		if !errors.Is(e, ErrProfileCandidate) || called || r.SourceKey != "" {
			t.Fatal("blocked/recycled row allowed", p.LegacyID, e)
		}
	}
	if selected.LegacyID == "" {
		t.Fatal("missing selected fixture")
	}
	v, e := ReviewProfileCandidate(ctx, src, plan.SourceSHA256, plan.PlanSHA256, selected.SourceRow, selected.LegacyID)
	if e != nil || v.Profile.Name != "Review this only" || v.Profile.VersionRequest != "latest_unpinned" || v.Profile.VersionHint != "" || len(v.SourceKey) != 64 {
		t.Fatal("wrong eligible row", v, e)
	}
	if r, e := ReviewProfileCandidate(ctx, src, plan.SourceSHA256, plan.PlanSHA256, selected.SourceRow, "opaque"); !errors.Is(e, ErrProfileCandidate) || r.SourceKey != "" {
		t.Fatal("row/ID pair not exact", e)
	}
	if r, e := ReviewProfileCandidate(ctx, src, plan.SourceSHA256, strings.Repeat("0", 64), selected.SourceRow, selected.LegacyID); !errors.Is(e, ErrProfileCandidatePlan) || r.SourceKey != "" {
		t.Fatal("changed plan accepted", e)
	}
	if r, e := ReviewProfileCandidate(ctx, src, strings.Repeat("0", 64), plan.PlanSHA256, selected.SourceRow, selected.LegacyID); !errors.Is(e, ErrSnapshotDigestMismatch) || r.SourceKey != "" {
		t.Fatal("changed snapshot accepted", e)
	}
	other := fixtureSnapshot(t, func(db *sql.DB) {
		insertPlanProfile(t, db, "original-id", "Different snapshot name", "", 0, fixtureObject(t, "original-id", "Different snapshot name", "", "chromium", "", false))
	})
	otherPlan, e := PlanFromSnapshot(ctx, other, true)
	if e != nil {
		t.Fatal(e)
	}
	p := otherPlan.Profiles[0]
	next, e := ReviewProfileCandidate(ctx, other, otherPlan.SourceSHA256, otherPlan.PlanSHA256, p.SourceRow, p.LegacyID)
	if e != nil || next.SourceKey != v.SourceKey || next.SourceSHA256 == v.SourceSHA256 || next.PlanSHA256 == v.PlanSHA256 {
		t.Fatal("same stable old ID across changed snapshot/case not conservatively keyed", next, e)
	}
	path := filepath.Join(src, BackupFilename)
	before := read(t, path)
	mutated := bytes.Clone(before)
	mutated[len(mutated)-1] ^= 1
	r, e := ReviewProfileCandidateWithCheck(ctx, src, plan.SourceSHA256, plan.PlanSHA256, selected.SourceRow, selected.LegacyID,
		func(ReviewedProfileCandidate) error { return os.WriteFile(path, mutated, 0600) })
	if !errors.Is(e, ErrSourceChanged) || r.SourceKey != "" || !bytes.Equal(mutated, read(t, path)) {
		t.Fatal("source changed during trusted verification callback was accepted or altered", r, e)
	}
}
