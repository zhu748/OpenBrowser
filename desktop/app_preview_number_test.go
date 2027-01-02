package main

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/templates"
)

func TestPreviewNumberAppProjectionAndReviewedMappingAgree(t *testing.T) {
	a, db, existing, _ := manualBackupFixture(t)
	if existing.PreviewNumber != 1 {
		t.Fatal(existing)
	}
	_, target := migrationProfileVerifiedTarget(t, a, db)
	ordinary, e := a.CreatePreviewProfile("Ordinary", target.GroupID, "chromium", target.Tag, target.SHA256)
	if e != nil || ordinary.Profile.PreviewNumber != 2 {
		t.Fatal(ordinary, e)
	}
	// The supported template opens an ordinary window draft seeded with
	// its verified reference. Exact same ordinary native create method.
	a.templates.store, e = templates.Open(filepath.Join(t.TempDir(), "templates"))
	if e != nil {
		t.Fatal(e)
	}
	tpl, e := a.CreatePreviewTemplate("Static reference", "", "chromium", target.Tag, target.SHA256)
	if e != nil {
		t.Fatal(e)
	}
	row, e := a.GetPreviewTemplate(tpl.Template.ID)
	if e != nil {
		t.Fatal(e)
	}
	fromTemplate, e := a.CreatePreviewProfile("From reviewed template", target.GroupID, row.Family, row.Version, row.KernelDigest)
	if e != nil || fromTemplate.Profile.PreviewNumber != 3 {
		t.Fatal(fromTemplate, e)
	}
	src, plan, legacy := migrationProfileSnapshotFixture(t, "Number-legacy-ID", "Synthetic metadata")
	selectMigrationProfileSource(t, a, src)
	review := reviewMigrationProfile(t, a, plan, legacy, target)
	created, e := a.ApplyPreviewMigrationProfile(review.Ticket, review.ReviewSHA256, true)
	if e != nil || created.PreviewNumber != 4 || created.Status != "created" {
		t.Fatal(created, e)
	}
	snapshot, e := a.GetPreviewProfileSnapshot()
	if e != nil || len(snapshot.Profiles) != 4 {
		t.Fatal(snapshot, e)
	}
	want := map[string]uint64{existing.ID: 1, ordinary.Profile.ID: 2, fromTemplate.Profile.ID: 3, created.TargetProfileID: 4}
	for _, p := range snapshot.Profiles {
		if want[p.ID] != p.PreviewNumber {
			t.Fatal(p)
		}
	}
	list, e := a.ListProfiles()
	if e != nil || len(list) != 4 {
		t.Fatal(list, e)
	}
	for _, p := range list {
		if want[p.ID] != p.PreviewNumber {
			t.Fatal(p)
		}
	}
	prior, e := a.InspectPreviewMigrationProfile(plan.SourceSHA256, plan.PlanSHA256, legacy.SourceRow, legacy.LegacyID)
	if e != nil || !prior.Found || prior.Previous == nil || prior.Previous.PreviewNumber != 4 || prior.Previous.TargetProfileID != created.TargetProfileID {
		t.Fatal(prior, e)
	}
	b, e := json.Marshal(snapshot)
	if e != nil || !bytes.Contains(b, []byte(`"previewNumber":4`)) || bytes.Contains(b, []byte("previewNumberHighWater")) {
		t.Fatal("wrong read-only wire projection", e)
	}
}

func TestPreviewNumberUnknownOmittedFromViews(t *testing.T) {
	p := profiledb.Profile{ID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Revision: 1}
	b, e := json.Marshal(profileView(p))
	if e != nil || bytes.Contains(b, []byte("previewNumber")) {
		t.Fatal("legacy unknown became a visible number", e)
	}
	d, e := json.Marshal(profiledb.ProfileDraft{Name: "Synthetic"})
	if e != nil || bytes.Contains(d, []byte("previewNumber")) {
		t.Fatal("number exposed as writable draft field", e)
	}
}
