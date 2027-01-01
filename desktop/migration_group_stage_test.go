package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	_ "modernc.org/sqlite"
)

func migrationFixtureBytes(t *testing.T, path string) []byte {
	t.Helper()
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	return b
}

func migrationGroupStageFixture(t *testing.T) (string, string, legacymigration.GroupStageReceipt) {
	t.Helper()
	src, snapshot, stage := migrationGroupPrivateFixture(t), migrationGroupPrivateFixture(t), migrationGroupPrivateFixture(t)
	path := filepath.Join(src, legacymigration.LegacyDatabase)
	f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		t.Fatal(e)
	}
	f.Close()
	db, e := sql.Open("sqlite", path)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	schema := migrationFixtureBytes(t, "internal/legacymigration/testdata/current-schema.sql")
	if _, e = db.Exec(string(schema)); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("INSERT INTO groups(id,name,data) VALUES(?,?,?),(?,?,?)", "ga", "迁移测试 A", `{"id":"ga","name":"迁移测试 A","secret":"SYNTHETIC_PRIVATE_NOT_GROUP_METADATA"}`,
		"gb", "迁移测试 B", `{"id":"gb","name":"迁移测试 B"}`); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("INSERT INTO profiles(id,name,group_id,trashed,data) VALUES(?,?,?,?,?)", "not-imported", "SYNTHETIC_PRIVATE_PROFILE", "ga", 0,
		`{"id":"not-imported","name":"SYNTHETIC_PRIVATE_PROFILE","groupId":"ga","trashed":false,"engine":"chromium","engineVersion":"158.0.0.1"}`); e != nil {
		t.Fatal(e)
	}
	if e = db.Close(); e != nil {
		t.Fatal(e)
	}
	checkVisible := func(e error) {
		t.Helper()
		if runtime.GOOS == "windows" {
			if !errors.Is(e, legacymigration.ErrDurability) {
				t.Fatal(e)
			}
		} else if e != nil {
			t.Fatal(e)
		}
	}
	ctx := context.Background()
	b, e := legacymigration.BackupOfflineCopyVerified(ctx, src, snapshot, true)
	checkVisible(e)
	p, e := legacymigration.PlanFromSnapshotMatchingDigest(ctx, snapshot, true, b.SnapshotSHA256)
	if e != nil {
		t.Fatal(e)
	}
	r, e := legacymigration.StageGroupMetadata(ctx, snapshot, stage, p.SourceSHA256, p.PlanSHA256, []string{"ga", "gb"}, true)
	checkVisible(e)
	return snapshot, stage, r
}

func TestNativeGroupStageSelectionAndApplyActualProfileStore(t *testing.T) {
	a, db, originalProfile, originalDir := manualBackupFixture(t)
	originalBrowser := filepath.Join(originalDir, "synthetic-original-file")
	if e := os.WriteFile(originalBrowser, []byte("original browser data"), 0600); e != nil {
		t.Fatal(e)
	}
	snapshot, stage, artifact := migrationGroupStageFixture(t)
	snapshotFile, stageFile := filepath.Join(snapshot, legacymigration.BackupFilename), filepath.Join(stage, legacymigration.GroupStageFilename)
	snapshotBytes, stageBytes := migrationFixtureBytes(t, snapshotFile), migrationFixtureBytes(t, stageFile)
	var stageCalls int
	a.setMigrationPicker(func() (string, error) { return snapshot, nil })
	a.setMigrationGroupStagePicker(func() (string, error) { stageCalls++; return stage, nil })
	if r, e := a.SelectPreviewMigrationGroupStage(artifact.SourceSHA256, artifact.ApprovedPlanSHA256); e != errMigrationGroupTicket || r.Review != nil || stageCalls != 0 {
		t.Fatal("stage exposed without native source review", r, e)
	}
	if selection, e := a.SelectPreviewMigrationPlan(true); e != nil || selection.Plan == nil || selection.Plan.SourceSHA256 != artifact.SourceSHA256 {
		t.Fatal(selection, e)
	}
	if r, e := a.SelectPreviewMigrationGroupStage(artifact.SourceSHA256, strings.Repeat("f", 64)); e != errMigrationGroupTicket || r.Review != nil || stageCalls != 0 {
		t.Fatal("stale source allowed native stage selection", r, e)
	}
	selectStage := func() *MigrationGroupStageReview {
		t.Helper()
		selection, e := a.SelectPreviewMigrationGroupStage(artifact.SourceSHA256, artifact.ApprovedPlanSHA256)
		if e != nil || selection.Cancelled || selection.Review == nil || selection.Review.ManifestSHA256 != artifact.ManifestSHA256 || selection.Review.GroupCount != 2 ||
			len(selection.Review.Groups) != 2 || selection.Review.Groups[0].Name != "迁移测试 A" || selection.Review.Groups[0].SourceRow == "" || selection.Review.Groups[0].LegacyID != "ga" {
			t.Fatal("bad native group review", selection, e)
		}
		return selection.Review
	}
	review := selectStage()
	out, e := json.Marshal(review)
	if e != nil {
		t.Fatal(e)
	}
	for _, secret := range []string{snapshot, stage, "SYNTHETIC_PRIVATE_NOT_GROUP_METADATA", "SYNTHETIC_PRIVATE_PROFILE", "path", "directory"} {
		if bytes.Contains(out, []byte(secret)) {
			t.Fatal("unsafe review field")
		}
	}
	if r, e := a.ApplyPreviewMigrationGroupStage("untrusted ticket", review.ManifestSHA256, true); e != errMigrationGroupTicket || r.Created != 0 {
		t.Fatal("fake ticket accepted")
	}
	if r, e := a.ApplyPreviewMigrationGroupStage(review.Ticket, review.ManifestSHA256, false); e != errMigrationGroupTicket || r.Created != 0 {
		t.Fatal("unconfirmed apply accepted")
	}
	// Keep original source/plan SHA strings but change the staged row name.
	tampered := bytes.Replace(stageBytes, []byte("迁移测试 A"), []byte("Unapproved"), 1)
	if bytes.Equal(tampered, stageBytes) {
		t.Fatal("invalid tamper fixture")
	}
	if e = os.WriteFile(stageFile, tampered, 0600); e != nil {
		t.Fatal(e)
	}
	if r, e := a.ApplyPreviewMigrationGroupStage(review.Ticket, review.ManifestSHA256, true); e != legacymigration.ErrGroupStageConflict || r.Created != 0 {
		t.Fatal("altered stage accepted", r, e)
	}
	if e = os.WriteFile(stageFile, stageBytes, 0600); e != nil {
		t.Fatal(e)
	}
	if r, e := a.ApplyPreviewMigrationGroupStage(review.Ticket, review.ManifestSHA256, true); e != errMigrationGroupTicket || r.Created != 0 {
		t.Fatal("failed application ticket reused", r, e)
	}
	if g, e := db.ListGroups(); e != nil || len(g) != 0 {
		t.Fatal("failed applications changed store", g, e)
	}
	review = selectStage()
	mutatedSource := bytes.Clone(snapshotBytes)
	mutatedSource[len(mutatedSource)-1] ^= 1
	if e = os.WriteFile(snapshotFile, mutatedSource, 0600); e != nil {
		t.Fatal(e)
	}
	if r, e := a.ApplyPreviewMigrationGroupStage(review.Ticket, review.ManifestSHA256, true); e != legacymigration.ErrSnapshotDigestMismatch || r.Created != 0 {
		t.Fatal("altered original source accepted", r, e)
	}
	if e = os.WriteFile(snapshotFile, snapshotBytes, 0600); e != nil {
		t.Fatal(e)
	}
	if g, e := db.ListGroups(); e != nil || len(g) != 0 {
		t.Fatal("source refusal changed store", g, e)
	}
	review = selectStage()
	// A caller cannot alter backend-retained exact review rows through the
	// returned native result (or supply any name/ID at apply time).
	review.Groups[0].Name = "Untrusted renderer edit"
	r, e := a.ApplyPreviewMigrationGroupStage(review.Ticket, review.ManifestSHA256, true)
	if e != nil || r.Created != 2 || r.PreviouslyApplied || r.DurabilityUncertain != (runtime.GOOS == "windows") || r.GroupCount != 2 || len(r.Groups) != 2 || r.Groups[0].Status != profiledb.GroupImportCreated {
		t.Fatal("actual group application failed", r, e)
	}
	groups, e := a.ListGroups()
	if e != nil || len(groups) != 2 {
		t.Fatal(groups, e)
	}
	for _, row := range groups {
		if row.Name != "迁移测试 A" && row.Name != "迁移测试 B" {
			t.Fatal("unreviewed name applied", row)
		}
	}
	if p, e := db.GetProfile(originalProfile.ID); e != nil || p != originalProfile || string(migrationFixtureBytes(t, originalBrowser)) != "original browser data" {
		t.Fatal("original profile or bytes changed", e)
	}
	if !bytes.Equal(snapshotBytes, migrationFixtureBytes(t, snapshotFile)) || !bytes.Equal(stageBytes, migrationFixtureBytes(t, stageFile)) {
		t.Fatal("native application modified input files")
	}
	review = selectStage()
	r, e = a.ApplyPreviewMigrationGroupStage(review.Ticket, review.ManifestSHA256, true)
	if e != nil || !r.PreviouslyApplied || r.Created != 0 || r.DurabilityUncertain || r.Groups[0].Status != profiledb.GroupImportPresentUnchanged {
		t.Fatal("historical proof retry failed", r, e)
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("group import triggered kernel/browser action")
	}
}

func TestNativeGroupStageTicketExpiryCancelAndSuperseding(t *testing.T) {
	a, db, _, _ := manualBackupFixture(t)
	snapshot, stage, artifact := migrationGroupStageFixture(t)
	a.setMigrationPicker(func() (string, error) { return snapshot, nil })
	a.setMigrationGroupStagePicker(func() (string, error) { return stage, nil })
	plan := func() {
		t.Helper()
		if r, e := a.SelectPreviewMigrationPlan(true); e != nil || r.Plan == nil {
			t.Fatal(r, e)
		}
	}
	selectStage := func() *MigrationGroupStageReview {
		t.Helper()
		r, e := a.SelectPreviewMigrationGroupStage(artifact.SourceSHA256, artifact.ApprovedPlanSHA256)
		if e != nil || r.Review == nil {
			t.Fatal(r, e)
		}
		return r.Review
	}
	assertReject := func(r *MigrationGroupStageReview) {
		t.Helper()
		got, e := a.ApplyPreviewMigrationGroupStage(r.Ticket, r.ManifestSHA256, true)
		if e != errMigrationGroupTicket || got.Created != 0 {
			t.Fatal("stale ticket accepted", got, e)
		}
	}
	plan()
	old := selectStage()
	newer := selectStage()
	a.CancelPreviewMigrationGroupStage(old.Ticket) // cannot revoke newer review
	assertReject(old)
	a.CancelPreviewMigrationGroupStage(newer.Ticket)
	assertReject(newer)
	old = selectStage()
	a.migration.mu.Lock()
	a.migration.groupTicket.expires = time.Now().Add(-time.Second)
	a.migration.mu.Unlock()
	assertReject(old)
	old = selectStage()
	plan() // newer native snapshot selection invalidates old group ticket
	assertReject(old)
	old = selectStage()
	a.setMigrationGroupStagePicker(func() (string, error) { return "", nil })
	if r, e := a.SelectPreviewMigrationGroupStage(artifact.SourceSHA256, artifact.ApprovedPlanSHA256); e != nil || !r.Cancelled || r.Review != nil {
		t.Fatal(r, e)
	}
	assertReject(old)
	if g, e := db.ListGroups(); e != nil || len(g) != 0 {
		t.Fatal("stale/canceled tickets modified groups", g, e)
	}
}
