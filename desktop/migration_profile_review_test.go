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

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	_ "modernc.org/sqlite"
)

// This fixture isolates the already-tested immutable installed-generation
// verifier boundary. It never downloads or executes a browser: the App
// still must call Verify for each explicit review/apply and compare all
// returned immutable identity fields. Frozen SQLite, profile store and
// directory publication below are real, not mocks.
type migrationProfileVerifierFixture struct {
	generation      kernels.Installed
	calls, installs int
	onVerify        func()
	err             error
}

func (f *migrationProfileVerifierFixture) Install(context.Context, kernels.Version, kernels.Progress) (kernels.Installed, error) {
	f.installs++
	return kernels.Installed{}, errors.New("unexpected installation")
}
func (f *migrationProfileVerifierFixture) InstalledVersionsContext(context.Context) ([]kernels.Installed, error) {
	return []kernels.Installed{f.generation}, nil
}
func (f *migrationProfileVerifierFixture) Verify(ctx context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
	f.calls++
	if f.onVerify != nil {
		f.onVerify()
	}
	if e := ctx.Err(); e != nil {
		return kernels.Installed{}, e
	}
	if f.err != nil {
		return kernels.Installed{}, f.err
	}
	if ref != f.generation.Ref {
		return kernels.Installed{}, errors.New("synthetic private verifier path /fixture/private")
	}
	return f.generation, nil
}

func migrationProfileSnapshotFixture(t *testing.T, id, name string) (string, legacymigration.MigrationPlan, legacymigration.ProfilePlan) {
	t.Helper()
	src, snapshot := migrationGroupPrivateFixture(t), migrationGroupPrivateFixture(t)
	file := filepath.Join(src, legacymigration.LegacyDatabase)
	f, e := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		t.Fatal(e)
	}
	f.Close()
	db, e := sql.Open("sqlite", file)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if _, e = db.Exec(string(migrationFixtureBytes(t, "internal/legacymigration/testdata/current-schema.sql"))); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("INSERT INTO groups(id,name,data) VALUES(?,?,?)", "legacy-group", "Synthetic old group", `{"id":"legacy-group","name":"Synthetic old group"}`); e != nil {
		t.Fatal(e)
	}
	body, e := json.Marshal(map[string]any{"id": id, "name": name, "groupId": "legacy-group", "trashed": false, "engine": "chromium", "engineVersion": "latest",
		"cookies": "SYNTHETIC_PRIVATE_COOKIE", "password": "SYNTHETIC_PRIVATE_PASSWORD", "profilePath": "/synthetic/original/path", "fingerprint": "SYNTHETIC_IGNORED_PROFILE_ATTRIBUTES"})
	if e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("INSERT INTO profiles(id,name,group_id,trashed,data) VALUES(?,?,?,?,?)", id, name, "legacy-group", 0, string(body)); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("INSERT INTO profiles(id,name,trashed,data) VALUES(?,?,0,?)", "opaque", "Opaque blocked fixture", []byte("OBS1SYNTHETIC_PRIVATE_OPAQUE")); e != nil {
		t.Fatal(e)
	}
	if e = db.Close(); e != nil {
		t.Fatal(e)
	}
	r, e := legacymigration.BackupOfflineCopyVerified(context.Background(), src, snapshot, true)
	if runtime.GOOS == "windows" {
		if !errors.Is(e, legacymigration.ErrDurability) {
			t.Fatal(e)
		}
	} else if e != nil {
		t.Fatal(e)
	}
	p, e := legacymigration.PlanFromSnapshotMatchingDigest(context.Background(), snapshot, true, r.SnapshotSHA256)
	if e != nil {
		t.Fatal(e)
	}
	for _, row := range p.Profiles {
		if row.LegacyID == id && row.Disposition == legacymigration.MetadataCandidate {
			return snapshot, p, row
		}
	}
	t.Fatal("fixture missing eligible row")
	return "", legacymigration.MigrationPlan{}, legacymigration.ProfilePlan{}
}

func migrationProfileVerifiedTarget(t *testing.T, a *App, db *profiledb.Store) (*migrationProfileVerifierFixture, MigrationProfileTargetSelection) {
	t.Helper()
	g, e := db.CreateGroup("Explicit new target group")
	if e != nil {
		t.Fatal(e)
	}
	ref := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("a", 64)}
	f := &migrationProfileVerifierFixture{generation: kernels.Installed{Ref: ref, Tag: "159.0.0.2", Platform: kernels.HostPlatform(),
		TreeSHA256: strings.Repeat("b", 64), Integrity: "verified", PrereleaseKnown: true}}
	a.tasks.store = f
	return f, MigrationProfileTargetSelection{Name: "Explicit empty imported name", GroupID: g.ID, GroupRevision: g.Revision, Kernel: string(ref.Kernel), Tag: f.generation.Tag, SHA256: ref.SHA256}
}

func selectMigrationProfileSource(t *testing.T, a *App, snapshot string) *legacymigration.MigrationPlan {
	t.Helper()
	a.setMigrationPicker(func() (string, error) { return snapshot, nil })
	r, e := a.SelectPreviewMigrationPlan(true)
	if e != nil || r.Plan == nil {
		t.Fatal("native source selection failed", e)
	}
	return r.Plan
}
func reviewMigrationProfile(t *testing.T, a *App, p legacymigration.MigrationPlan, row legacymigration.ProfilePlan, target MigrationProfileTargetSelection) *MigrationProfileReview {
	t.Helper()
	r, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, target)
	if e != nil || r.Review == nil || r.Previous != nil {
		t.Fatal("native candidate review failed", r, e)
	}
	return r.Review
}

func TestNativeReviewedLegacyProfileCreatesOnlyNewEmptyIsolatedMetadata(t *testing.T) {
	a, db, existing, existingDir := manualBackupFixture(t)
	marker := filepath.Join(existingDir, "original-synthetic-file")
	if e := os.WriteFile(marker, []byte("preserved external profile contents"), 0600); e != nil {
		t.Fatal(e)
	}
	src, p, row := migrationProfileSnapshotFixture(t, "Legacy-ID", "Synthetic legacy display")
	sourcePath := filepath.Join(src, legacymigration.BackupFilename)
	sourceBytes := migrationFixtureBytes(t, sourcePath)
	k, target := migrationProfileVerifiedTarget(t, a, db)
	if r, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, target); e != errMigrationProfileTicket || r.Review != nil || k.calls != 0 {
		t.Fatal("no trusted native snapshot prerequisite", r, e)
	}
	selectMigrationProfileSource(t, a, src)
	if inspected, e := a.InspectPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID); e != nil || inspected.Found || inspected.Previous != nil || k.calls != 0 {
		t.Fatal("new source inspection consulted kernel or reported prior", inspected, e)
	}
	for _, invalid := range []string{"opaque", "missing"} {
		if r, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, invalid, target); e != legacymigration.ErrProfileCandidate || r.Review != nil || k.calls != 0 {
			t.Fatal("untrusted source row selector accepted", r, e)
		}
	}
	review := reviewMigrationProfile(t, a, p, row, target)
	if review.SourceName != row.Name || review.VersionRequest != "latest_unpinned" || review.VersionHint != "" || review.LegacyGroupID != "legacy-group" ||
		review.Target.GroupName != "Explicit new target group" || review.Target.Tag != target.Tag || review.Target.Family != "chromium" || review.Target.TreeSHA256 != k.generation.TreeSHA256 || k.calls != 1 {
		t.Fatal("actual reviewed source and fresh mapping mismatch", review)
	}
	wire, e := json.Marshal(review)
	if e != nil {
		t.Fatal(e)
	}
	for _, secret := range []string{src, "SYNTHETIC_PRIVATE_COOKIE", "SYNTHETIC_PRIVATE_PASSWORD", "/synthetic/original/path", "SYNTHETIC_IGNORED_PROFILE_ATTRIBUTES", "sourceKey", "dataDirId"} {
		if bytes.Contains(wire, []byte(secret)) {
			t.Fatal("private nonmetadata escaped review")
		}
	}
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, false); e != errMigrationProfileTicket || r.TargetProfileID != "" {
		t.Fatal("unconfirmed import accepted", r, e)
	}
	if ps, e := db.ListProfiles(); e != nil || len(ps) != 1 {
		t.Fatal("review created a profile", ps, e)
	}
	r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true)
	if e != nil || r.Status != "created" || r.PreviouslyImported || !r.ExactSource || r.TargetProfileID == existing.ID || r.TargetProfileID == row.LegacyID ||
		r.DurabilityUncertain != (runtime.GOOS == "windows") || k.calls != 2 || k.installs != 0 || a.processes.manager != nil {
		t.Fatal("wrong actual import receipt or activated browser", r, e, k.calls)
	}
	created, e := db.GetProfile(r.TargetProfileID)
	if e != nil || created.Revision != 1 || created.Name != target.Name || created.GroupID != target.GroupID || created.Family != profiledb.Chromium ||
		created.Version != target.Tag || created.KernelDigest != target.SHA256 || created.Archived || created.Favorite || created.Remark != "" || bool(created.OpenBlankPage) {
		t.Fatal("nonempty or wrong explicit metadata", created, e)
	}
	dir, e := db.PrepareDataDir(created.ID, created.Revision)
	if e != nil || dir == existingDir {
		t.Fatal("isolation directory reused", e)
	}
	entries, e := os.ReadDir(dir)
	if e != nil || len(entries) != 0 {
		t.Fatal("copied source content or nonempty new directory", entries, e)
	}
	if old, e := db.GetProfile(existing.ID); e != nil || old != existing || string(migrationFixtureBytes(t, marker)) != "preserved external profile contents" {
		t.Fatal("existing record/path modified", e)
	}
	if !bytes.Equal(sourceBytes, migrationFixtureBytes(t, sourcePath)) {
		t.Fatal("old snapshot modified")
	}
	if again, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != errMigrationProfileTicket || again.TargetProfileID != "" {
		t.Fatal("ticket replay accepted", again, e)
	}
	// Subsequent user actions must never be reversed. History is proven
	// even with the verified kernel no longer available, and no mapping
	// needs to be selected again.
	if _, e = db.SetProfileArchived(context.Background(), created.ID, 1, true); e != nil {
		t.Fatal(e)
	}
	k.err = errors.New("missing installed generation, synthetic private path")
	inspected, e := a.InspectPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID)
	if e != nil || !inspected.Found || inspected.Previous == nil || !inspected.Previous.ExactSource || inspected.Previous.Status != "archived" || k.calls != 2 {
		t.Fatal("pure prior inspection required a working installed generation", inspected, e)
	}
	prior, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, MigrationProfileTargetSelection{})
	if e != nil || prior.Review != nil || prior.Previous == nil || !prior.Previous.ExactSource || !prior.Previous.PreviouslyImported ||
		prior.Previous.Status != "archived" || prior.Previous.TargetProfileID != created.ID || k.calls != 2 {
		t.Fatal("historical source incorrectly required old mapping or repeated", prior, e)
	}
	other, otherPlan, otherRow := migrationProfileSnapshotFixture(t, "legacy-id", "Another frozen snapshot")
	selectMigrationProfileSource(t, a, other)
	inspected, e = a.InspectPreviewMigrationProfile(otherPlan.SourceSHA256, otherPlan.PlanSHA256, otherRow.SourceRow, otherRow.LegacyID)
	if e != nil || !inspected.Found || inspected.Previous == nil || inspected.Previous.ExactSource || inspected.Previous.SourceSHA256 != p.SourceSHA256 || k.calls != 2 {
		t.Fatal("pure prior inspection reattributed history to changed snapshot", inspected, e)
	}
	prior, e = a.ReviewPreviewMigrationProfile(otherPlan.SourceSHA256, otherPlan.PlanSHA256, otherRow.SourceRow, otherRow.LegacyID, MigrationProfileTargetSelection{})
	if e != nil || prior.Review != nil || prior.Previous == nil || prior.Previous.ExactSource || !prior.Previous.PreviouslyImported ||
		prior.Previous.SourceSHA256 != p.SourceSHA256 || prior.Previous.PlanSHA256 != p.PlanSHA256 || prior.Previous.TargetProfileID != created.ID || k.calls != 2 {
		t.Fatal("same stable legacy id in new source bypassed dedup", prior, e)
	}
	if ps, e := db.ListProfiles(); e != nil || len(ps) != 2 {
		t.Fatal("historical review wrote more profiles", ps, e)
	}
}

func TestNativeReviewedProfileRefusesChangedMappingGenerationAndSource(t *testing.T) {
	a, db, _, _ := manualBackupFixture(t)
	src, p, row := migrationProfileSnapshotFixture(t, "legacy-profile", "Synthetic source name")
	sourcePath := filepath.Join(src, legacymigration.BackupFilename)
	sourceBytes := migrationFixtureBytes(t, sourcePath)
	k, target := migrationProfileVerifiedTarget(t, a, db)
	selectMigrationProfileSource(t, a, src)
	bad := target
	bad.Kernel = string(kernels.Camoucat)
	if r, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, bad); e != errMigrationProfileMapping || r.Review != nil {
		t.Fatal("family mismatch accepted", e)
	}
	k.generation.PrereleaseKnown = false
	if r, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, target); e != errMigrationProfilePrerelease || r.Review != nil {
		t.Fatal("unknown prerelease status accepted without consent", e)
	}
	k.generation.PrereleaseKnown = true
	review := reviewMigrationProfile(t, a, p, row, target)
	oldTree := k.generation.TreeSHA256
	k.generation.TreeSHA256 = strings.Repeat("c", 64)
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != errMigrationProfileTicket || r.TargetProfileID != "" {
		t.Fatal("changed payload tree accepted", r, e)
	}
	k.generation.TreeSHA256 = oldTree
	review = reviewMigrationProfile(t, a, p, row, target)
	mutated := bytes.Clone(sourceBytes)
	mutated[len(mutated)-1] ^= 1
	k.onVerify = func() {
		if e := os.WriteFile(sourcePath, mutated, 0600); e != nil {
			t.Fatal(e)
		}
	}
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != legacymigration.ErrSourceChanged || r.TargetProfileID != "" {
		t.Fatal("source replacement during verified generation callback accepted", r, e)
	}
	k.onVerify = nil
	if e := os.WriteFile(sourcePath, sourceBytes, 0600); e != nil {
		t.Fatal(e)
	}
	review = reviewMigrationProfile(t, a, p, row, target)
	g, e := db.UpdateGroup(target.GroupID, target.GroupRevision, "Changed group name")
	if e != nil {
		t.Fatal(e)
	}
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != profiledb.ErrStale || r.TargetProfileID != "" {
		t.Fatal("changed target group accepted", r, e)
	}
	target.GroupRevision = g.Revision
	review = reviewMigrationProfile(t, a, p, row, target)
	a.migration.mu.Lock()
	a.migration.profileTicket.expires = time.Now().Add(-time.Second)
	a.migration.mu.Unlock()
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != errMigrationProfileTicket || r.TargetProfileID != "" {
		t.Fatal("expired ticket accepted", r, e)
	}
	review = reviewMigrationProfile(t, a, p, row, target)
	a.CancelPreviewMigrationProfile(review.Ticket)
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != errMigrationProfileTicket || r.TargetProfileID != "" {
		t.Fatal("cancelled ticket accepted", r, e)
	}
	review = reviewMigrationProfile(t, a, p, row, target)
	selectMigrationProfileSource(t, a, src)
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != errMigrationProfileTicket || r.TargetProfileID != "" {
		t.Fatal("superseded source review accepted", r, e)
	}
	if ps, e := db.ListProfiles(); e != nil || len(ps) != 1 || a.processes.manager != nil || k.installs != 0 {
		t.Fatal("failed import wrote profile or started browser", ps, e)
	}
	if !bytes.Equal(sourceBytes, migrationFixtureBytes(t, sourcePath)) {
		t.Fatal("import boundary changed source")
	}
}

func TestNativeLegacyProfileInspectRequiresExistingStoreAndNeverVerifiesKernel(t *testing.T) {
	src, p, row := migrationProfileSnapshotFixture(t, "legacy-inspect", "Synthetic review")
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	selectMigrationProfileSource(t, a, src)
	r, e := a.InspectPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID)
	if e != errPreviewMigrationUnavailable || r.Found || r.Previous != nil || a.profiles.store != nil || a.tasks.store != nil {
		t.Fatal("inspection initialized services/store or fabricated absence", r, e)
	}
	if review, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, MigrationProfileTargetSelection{}); e != errPreviewMigrationUnavailable || review.Review != nil || review.Previous != nil || a.profiles.store != nil || a.tasks.store != nil {
		t.Fatal("review initialized services/store before consent", review, e)
	}
}

func TestNativeLegacyProfileRefusesExactActiveOrUnconfirmedKernelGeneration(t *testing.T) {
	a, db, _, _ := manualBackupFixture(t)
	src, p, row := migrationProfileSnapshotFixture(t, "legacy-concurrent", "Synthetic source")
	k, target := migrationProfileVerifiedTarget(t, a, db)
	selectMigrationProfileSource(t, a, src)
	ref := k.generation.Ref
	job := func(r kernels.InstallRef, state string) {
		a.tasks.mu.Lock()
		defer a.tasks.mu.Unlock()
		// Synthetic task state only; no install, goroutine or browser.
		a.tasks.jobs["synthetic"] = &kernelJob{ref: r, status: KernelInstallStatus{State: state}}
	}
	clearJob := func() {
		a.tasks.mu.Lock()
		defer a.tasks.mu.Unlock()
		delete(a.tasks.jobs, "synthetic")
		delete(a.tasks.blocked, ref)
	}
	defer clearJob()
	for _, state := range []string{"downloading", "installing", "cancelling", "published_unconfirmed", "publication_unconfirmed"} {
		job(ref, state)
		if r, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, target); e != errMigrationProfileMapping || r.Review != nil || k.calls != 0 {
			t.Fatal("active/unconfirmed exact install was reviewed", state, e)
		}
		clearJob()
	}
	// A progress/publication change during the expensive hash is checked
	// again after Verify, not accepted just because the tree was visible.
	k.onVerify = func() { job(ref, "installing") }
	if r, e := a.ReviewPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID, target); e != errMigrationProfileMapping || r.Review != nil {
		t.Fatal("same generation began installing during review", e)
	}
	k.onVerify = nil
	clearJob()
	review := reviewMigrationProfile(t, a, p, row, target)
	k.onVerify = func() {
		a.tasks.mu.Lock()
		a.tasks.blocked[ref] = struct{}{}
		a.tasks.mu.Unlock()
	}
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != errMigrationProfileMapping || r.TargetProfileID != "" {
		t.Fatal("publication became blocked during apply verification", r, e)
	}
	k.onVerify = nil
	clearJob()
	if ps, e := db.ListProfiles(); e != nil || len(ps) != 1 {
		t.Fatal("unconfirmed generation committed a profile", ps, e)
	}
	// Unrelated immutable generations do not block the selected one.
	job(kernels.InstallRef{Kernel: ref.Kernel, SHA256: strings.Repeat("f", 64)}, "downloading")
	review = reviewMigrationProfile(t, a, p, row, target)
	if inspected, e := a.InspectPreviewMigrationProfile(p.SourceSHA256, p.PlanSHA256, row.SourceRow, row.LegacyID); e != nil || inspected.Found || inspected.Previous != nil {
		t.Fatal("inspection unexpectedly applied unconsumed review", inspected, e)
	}
	if r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true); e != errMigrationProfileTicket || r.TargetProfileID != "" {
		t.Fatal("new historical inspection did not revoke previous review ticket", r, e)
	}
	review = reviewMigrationProfile(t, a, p, row, target)
	r, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true)
	if e != nil || r.Status != "created" || r.TargetProfileID == "" || k.installs != 0 {
		t.Fatal("unrelated generation incorrectly blocked or caused side effect", r, e)
	}
}
