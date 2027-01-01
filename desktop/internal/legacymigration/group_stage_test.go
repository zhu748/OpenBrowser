package legacymigration

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func groupStageFixture(t *testing.T) (string, MigrationPlan, []byte) {
	t.Helper()
	src := fixtureSnapshot(t, func(db *sql.DB) {
		execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES(?,?,?)", "team-a", "团队 A", `{"id":"team-a","name":"团队 A","secret":"SYNTHETIC_ONLY_NEVER_IN_PLAN"}`)
		execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES(?,?,?)", "team-b", "Team B", `{"id":"team-b","name":"Team B"}`)
		execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES(?,?,?)", "opaque", "Encrypted group", []byte("OBS1"+privateSentinel))
		execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES(?,?,?)", "CaseID", "Case A", `{"id":"CaseID","name":"Case A"}`)
		execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES(?,?,?)", "caseid", "Case B", `{"id":"caseid","name":"Case B"}`)
		insertPlanProfile(t, db, "testprofile", "Not part of group manifest", "team-a", 0,
			fixtureObject(t, "testprofile", "Not part of group manifest", "team-a", "chromium", "158.0", false))
	})
	p, e := PlanFromSnapshot(context.Background(), src, true)
	if e != nil || !p.VerifyDigest() || p.Summary.GroupCandidates != 2 {
		t.Fatal("unexpected reviewed synthetic source", e)
	}
	return src, p, read(t, filepath.Join(src, BackupFilename))
}

func TestGroupMetadataStageExactMappingsAndIdempotency(t *testing.T) {
	src, p, original := groupStageFixture(t)
	dst := privateDir(t)
	ctx := context.Background()
	r, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-b", "team-a"}, true)
	if !backupVisible(e) || r.GroupCount != 2 || r.AlreadyPresent {
		t.Fatal("metadata stage failed", r, e)
	}
	file := filepath.Join(dst, GroupStageFilename)
	b := read(t, file)
	sum := sha256.Sum256(b)
	if r.ManifestBytes != int64(len(b)) || r.ManifestSHA256 != hex.EncodeToString(sum[:]) {
		t.Fatal("receipt not bound to actual file")
	}
	var manifest GroupStageManifest
	if e := json.Unmarshal(b, &manifest); e != nil {
		t.Fatal(e)
	}
	if manifest.Schema != 1 || manifest.ApplyAllowed || manifest.SourceSHA256 != p.SourceSHA256 || manifest.ApprovedPlanSHA256 != p.PlanSHA256 ||
		len(manifest.Groups) != 2 || manifest.Groups[0].LegacyID != "team-a" || manifest.Groups[0].Name != "团队 A" ||
		manifest.Groups[1].LegacyID != "team-b" || manifest.Groups[1].Name != "Team B" || manifest.Groups[0].TargetID == manifest.Groups[1].TargetID {
		t.Fatal("incorrect group mapping", manifest)
	}
	for _, g := range manifest.Groups {
		if len(g.TargetID) != 32 || g.TargetID == g.LegacyID || g.SourceRow == "" {
			t.Fatal("invalid staging identity")
		}
	}
	for _, text := range []string{privateSentinel, "Not part of group manifest", "Encrypted group", "CaseID"} {
		if bytes.Contains(b, []byte(text)) {
			t.Fatal("unselected unrelated or opaque content exported")
		}
	}
	r2, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a", "team-b"}, true)
	if !backupVisible(e) || !r2.AlreadyPresent || r2.ManifestSHA256 != r.ManifestSHA256 {
		t.Fatal("same operation not idempotently reconciled", r2, e)
	}
	other, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true)
	if !errors.Is(e, ErrGroupStageConflict) || other.ManifestSHA256 != "" {
		t.Fatal("different selection overwrote prior artifact", other, e)
	}
	if !bytes.Equal(b, read(t, file)) || !bytes.Equal(original, read(t, filepath.Join(src, BackupFilename))) {
		t.Fatal("source or staged contents modified")
	}
	// Same source row retains stable mapped ID even with a different
	// explicitly selected subset into a separate staging destination.
	subset := privateDir(t)
	if _, e := StageGroupMetadata(ctx, src, subset, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true); !backupVisible(e) {
		t.Fatal(e)
	}
	var part GroupStageManifest
	if e := json.Unmarshal(read(t, filepath.Join(subset, GroupStageFilename)), &part); e != nil || len(part.Groups) != 1 || part.Groups[0] != manifest.Groups[0] {
		t.Fatal("same source group mapped inconsistently", e)
	}
}

func TestGroupMetadataStageRejectsUnapprovedAndUnselectedBlockedInputs(t *testing.T) {
	src, p, original := groupStageFixture(t)
	dst := privateDir(t)
	ctx := context.Background()
	for _, attempt := range []struct {
		ids          []string
		source, plan string
		confirmed    bool
		want         error
	}{
		{[]string{"team-a"}, p.SourceSHA256, p.PlanSHA256, false, ErrGroupStageApproval},
		{[]string{"team-a"}, p.SourceSHA256, p.SourceSHA256, true, ErrGroupStageApproval},
		{[]string{"team-a"}, p.PlanSHA256, p.PlanSHA256, true, ErrSnapshotDigestMismatch},
		{[]string{"team-a", "opaque"}, p.SourceSHA256, p.PlanSHA256, true, ErrGroupStageSelection},
		{[]string{"CaseID"}, p.SourceSHA256, p.PlanSHA256, true, ErrGroupStageSelection},
		{[]string{"team-a", "team-a"}, p.SourceSHA256, p.PlanSHA256, true, ErrGroupStageSelection},
		{[]string{"unknown"}, p.SourceSHA256, p.PlanSHA256, true, ErrGroupStageSelection},
		{nil, p.SourceSHA256, p.PlanSHA256, true, ErrGroupStageSelection},
	} {
		r, e := StageGroupMetadata(ctx, src, dst, attempt.source, attempt.plan, attempt.ids, attempt.confirmed)
		if !errors.Is(e, attempt.want) || r.ManifestSHA256 != "" {
			t.Fatalf("bad selection/approval not refused: %v", e)
		}
		entries, e := os.ReadDir(dst)
		if e != nil || len(entries) != 0 {
			t.Fatal("refusal wrote destination")
		}
	}
	if r, e := StageGroupMetadata(ctx, src, src, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true); !errors.Is(e, ErrDestination) || r.ManifestSHA256 != "" {
		t.Fatal("source used as stage")
	}
	other := filepath.Join(dst, "active-store-fixture")
	if e := os.WriteFile(other, []byte("unrelated synthetic file"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true); !errors.Is(e, ErrGroupStageConflict) {
		t.Fatal("non-dedicated destination used", e)
	}
	if !bytes.Equal(original, read(t, filepath.Join(src, BackupFilename))) || string(read(t, other)) != "unrelated synthetic file" {
		t.Fatal("non-selected files changed")
	}
}

func TestGroupStageRefusesChangedSnapshotAtPublishBoundary(t *testing.T) {
	src, p, original := groupStageFixture(t)
	dst := privateDir(t)
	path := filepath.Join(src, BackupFilename)
	modified := bytes.Clone(original)
	modified[len(modified)-1] ^= 1
	r, e := stageGroupMetadata(context.Background(), src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true, func() {
		if e := os.WriteFile(path, modified, 0600); e != nil {
			t.Fatal(e)
		}
	})
	if !errors.Is(e, ErrSourceChanged) || r.ManifestSHA256 != "" {
		t.Fatal("source change accepted", r, e)
	}
	entries, e := os.ReadDir(dst)
	if e != nil || len(entries) != 0 {
		t.Fatal("source change emitted final or leftover stage")
	}
	if !bytes.Equal(modified, read(t, path)) {
		t.Fatal("operation unexpectedly changed external fixture replacement")
	}
}

func TestGroupStageExistingAlteredManifestNotOverwritten(t *testing.T) {
	src, p, _ := groupStageFixture(t)
	dst := privateDir(t)
	ctx := context.Background()
	if _, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true); !backupVisible(e) {
		t.Fatal(e)
	}
	path := filepath.Join(dst, GroupStageFilename)
	b := bytes.Clone(read(t, path))
	b[len(b)/2] ^= 1
	if e := os.WriteFile(path, b, 0600); e != nil {
		t.Fatal(e)
	}
	r, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true)
	if !errors.Is(e, ErrGroupStageConflict) || r.ManifestSHA256 != "" || !bytes.Equal(b, read(t, path)) {
		t.Fatal("altered existing artifact silently replaced or accepted", e)
	}
}

func TestConcurrentStageRefusesToTouchOtherPendingOutput(t *testing.T) {
	src, p, _ := groupStageFixture(t)
	dst := privateDir(t)
	ctx := context.Background()
	ready, resume := make(chan struct{}), make(chan struct{})
	type result struct {
		r GroupStageReceipt
		e error
	}
	done := make(chan result, 1)
	go func() {
		r, e := stageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true, func() {
			close(ready)
			<-resume
		})
		done <- result{r, e}
	}()
	select {
	case <-ready:
	case x := <-done:
		t.Fatal("first stage did not reach publish boundary", x.e)
	}
	other, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-b"}, true)
	close(resume)
	first := <-done
	if !errors.Is(e, ErrGroupStageConflict) || other.ManifestSHA256 != "" || !backupVisible(first.e) || first.r.GroupCount != 1 {
		t.Fatal("concurrent call overwrote or derailed first operation", e, first.e)
	}
	var m GroupStageManifest
	if e := json.Unmarshal(read(t, filepath.Join(dst, GroupStageFilename)), &m); e != nil || len(m.Groups) != 1 || m.Groups[0].LegacyID != "team-a" {
		t.Fatal("wrong final records", e)
	}
	es, e := os.ReadDir(dst)
	if e != nil || len(es) != 1 {
		t.Fatal("unexpected residual artifacts", e)
	}
}

// Cancel on the first context-aware digest read, after the initial
// recheck entry's cancellation test. This avoids a timing-dependent race.
type cancelOnDigestRead struct {
	context.Context
	cancel context.CancelFunc
	calls  int
}

func (c *cancelOnDigestRead) Err() error {
	c.calls++
	if c.calls == 2 {
		c.cancel()
	}
	return c.Context.Err()
}

func TestExistingGroupStageCancellationDuringDigestNotConflict(t *testing.T) {
	src, p, _ := groupStageFixture(t)
	dir := privateDir(t)
	if _, e := StageGroupMetadata(context.Background(), src, dir, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true); !backupVisible(e) {
		t.Fatal(e)
	}
	before := read(t, filepath.Join(dir, GroupStageFilename))
	dst, e := openBackupRoot(dir, true)
	if e != nil {
		t.Fatal(e)
	}
	defer dst.root.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	duringRead := &cancelOnDigestRead{Context: ctx, cancel: cancel}
	e = recheckExistingGroupStage(duringRead, dst, sha256.Sum256(before), int64(len(before)))
	if !errors.Is(e, context.Canceled) || errors.Is(e, ErrGroupStageConflict) {
		t.Fatalf("canceled digest reported as content conflict: %v", e)
	}
	if !bytes.Equal(before, read(t, filepath.Join(dir, GroupStageFilename))) {
		t.Fatal("cancel changed existing manifest")
	}
}
