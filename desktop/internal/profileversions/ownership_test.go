package profileversions

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCOWRefusesSourceReplacementBeforeCandidateReservation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("live Windows root handles may prevent synthetic directory rename")
	}
	f := createFixture(t)
	ctx := context.Background()
	moved := f.source + "-detached-test"
	f.service.fault = func(phase string) error {
		if phase != "validated" {
			return nil
		}
		if e := os.Rename(f.source, moved); e != nil {
			t.Fatal(e)
		}
		if e := os.Mkdir(f.source, 0700); e != nil {
			t.Fatal(e)
		}
		put(t, f.source, "sample", "replacement")
		return nil
	}
	r, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
	if e == nil || r.State != "not_published" {
		t.Fatal("detached bytes published", r, e)
	}
	assertData(t, moved, "older data")
	assertData(t, f.source, "replacement")
}

func TestCOWRefusesMissingMandatorySnapshotAtCommit(t *testing.T) {
	f := createFixture(t)
	ctx := context.Background()
	f.service.fault = func(phase string) error {
		if phase != "before_publish" {
			return nil
		}
		dir := filepath.Join(f.root, "browser-backups-v1", "snapshots")
		entries, e := os.ReadDir(dir)
		if e != nil || len(entries) != 1 {
			t.Fatal(entries, e)
		}
		// Synthetic storage damage; the old live data must still be intact.
		return os.Remove(filepath.Join(dir, entries[0].Name(), "payload", "sample"))
	}
	r, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
	if e == nil || r.State != "not_published" {
		t.Fatal("published without verified mandatory snapshot", r, e)
	}
	old, e := f.db.GetProfile(f.profile.ID)
	if e != nil || old != f.profile {
		t.Fatal(old, e)
	}
	assertData(t, f.source, "older data")
}

func TestRollbackRequiresTheExactSelectedStageReceiptAtCopy(t *testing.T) {
	f := createFixture(t)
	ctx := context.Background()
	a, e := f.backup.Create(ctx, f.profile.ID, f.profile.Revision)
	if e != nil {
		t.Fatal(e)
	}
	put(t, f.source, "sample", "different older session")
	up, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
	if e != nil {
		t.Fatal(e)
	}
	current := up.After
	active, e := f.db.PrepareDataDir(current.ID, current.Revision)
	if e != nil {
		t.Fatal(e)
	}
	put(t, active, "sample", "newer data")
	selected, e := f.service.StageRollback(ctx, current.ID, current.Revision, a.ID, oldRef, false)
	if e != nil {
		t.Fatal(e)
	}
	other, e := f.service.StageRollback(ctx, current.ID, current.Revision, up.Backup.ID, oldRef, false)
	if e != nil {
		t.Fatal(e)
	}
	// Both stages are legitimate for the same profile/revision/kernel, but
	// their historical data differ. Substitute an internally valid other
	// receipt and payload under the selected ID at the copy boundary.
	f.service.fault = func(phase string) error {
		if phase != "backed_up" {
			return nil
		}
		other.ID = selected.ID
		other.ManifestSHA256 = ""
		raw, e := json.Marshal(other)
		if e != nil {
			t.Fatal(e)
		}
		sum := sha256.Sum256(raw)
		other.ManifestSHA256 = hex.EncodeToString(sum[:])
		raw, e = json.Marshal(other)
		if e != nil {
			t.Fatal(e)
		}
		dir := filepath.Join(f.root, "browser-backups-v1", "restore-stages", selected.ID)
		put(t, filepath.Join(dir, "payload"), "sample", "different older session")
		return os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0600)
	}
	r, e := f.service.ApplyRollback(ctx, current.ID, current.Revision, a.ID, selected.ID, oldRef, false)
	if e == nil || r.State != "not_published" {
		t.Fatal("wrong historical stage activated", r, e)
	}
	got, e := f.db.GetProfile(current.ID)
	if e != nil || got != current {
		t.Fatal(got, e)
	}
	assertData(t, active, "newer data")
	// The alternate receipt is itself valid; the rejection is not merely a
	// checksum failure, it binds the exact selected receipt to the copy.
	if actual, e := f.backup.VerifyStaged(ctx, selected.ID); e != nil || actual != other {
		t.Fatal(actual, e)
	}
}

func TestCOWNeverCopiesIntoSubstituteCandidate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("live Windows candidate handles may prevent synthetic directory rename")
	}
	f := createFixture(t)
	ctx := context.Background()
	var substitute, detached string
	f.service.fault = func(phase string) error {
		if phase != "candidate_reserved" {
			return nil
		}
		rows, e := os.ReadDir(f.db.DataRoot())
		if e != nil {
			t.Fatal(e)
		}
		for _, row := range rows {
			if row.Name() == f.profile.DataDirID {
				continue
			}
			substitute = filepath.Join(f.db.DataRoot(), row.Name())
			detached = substitute + "-detached-test"
			if e = os.Rename(substitute, detached); e != nil {
				t.Fatal(e)
			}
			if e = os.Mkdir(substitute, 0700); e != nil {
				t.Fatal(e)
			}
		}
		return nil
	}
	r, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
	if e == nil || r.State != "not_published" || substitute == "" {
		t.Fatal(r, e)
	}
	for _, dir := range []string{substitute, detached} {
		rows, e := os.ReadDir(dir)
		if e != nil || len(rows) != 0 {
			t.Fatal("unapproved directory received copied data", rows, e)
		}
	}
	// The original snapshot remains usable after the refused activation.
	if _, e = f.backup.Verify(ctx, r.Backup.ID); e != nil {
		t.Fatal(e)
	}
	assertData(t, f.source, "older data")
}
