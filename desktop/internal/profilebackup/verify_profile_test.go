package profilebackup

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestVerifyForProfileExactSelectionAndHistoricalRevision(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("synthetic source"))
	m, err := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if checked, err := f.s.VerifyForProfile(ctx, f.p.ID, m.ID); err != nil || checked != m {
		t.Fatal(checked, err)
	}
	// Historical metadata may have an older revision. Verifying this copy
	// uses neither the current live payload nor a stopped-data lease.
	draft := f.p.ProfileDraft
	draft.Name = "Synthetic renamed"
	current, err := f.db.UpdateProfile(f.p.ID, f.p.Revision, draft)
	if err != nil {
		t.Fatal(err)
	}
	lease, err := processes.AcquireStoppedDataLease(f.db.DataRoot(), f.data)
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	put(t, filepath.Join(f.data, "sample"), []byte("changed synthetic live source"))
	if checked, err := f.s.VerifyForProfile(ctx, current.ID, m.ID); err != nil || checked != m {
		t.Fatal("historical private backup verification failed", checked, err)
	}
	checkText(t, filepath.Join(f.data, "sample"), "changed synthetic live source")
	if got, err := f.db.GetProfile(current.ID); err != nil || got != current {
		t.Fatal("verify changed current profile", got, err)
	}
	dirEmpty(t, f.s, restoreDir)
}

func TestVerifyForProfileRejectsOtherProfileBeforePayloadHash(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("synthetic source"))
	m, err := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if err != nil {
		t.Fatal(err)
	}
	other, err := f.db.CreateProfile(exampleDraft())
	if err != nil {
		t.Fatal(err)
	}
	// A corrupt payload would produce ErrIntegrity if it were inspected.
	// The wrong profile must be rejected at association admission first.
	put(t, filepath.Join(f.s.dir, snapshotDir, m.ID, "payload", "sample"), []byte("different synthetic bytes"))
	if checked, err := f.s.VerifyForProfile(ctx, other.ID, m.ID); !errors.Is(err, ErrInvalid) || checked != (Manifest{}) {
		t.Fatal("cross-profile association not rejected before payload hash", checked, err)
	}
	if checked, err := f.s.VerifyForProfile(ctx, f.p.ID, m.ID); !errors.Is(err, ErrIntegrity) || checked != (Manifest{}) {
		t.Fatal("corrupt selected payload not rejected", checked, err)
	}
	if checked, err := f.s.VerifyForProfile(ctx, f.p.ID, "../outside"); !errors.Is(err, ErrInvalid) || checked != (Manifest{}) {
		t.Fatal("path-like backup ID accepted", checked, err)
	}
}

func TestVerifyForProfileRefusesInconsistentSameRevisionAndFutureReceipt(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	m, err := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(f.s.dir, snapshotDir, m.ID, metadataFile)
	writeManifest := func(v Manifest) {
		t.Helper()
		v.ManifestSHA256 = manifestHash(v)
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	wrong := m
	wrong.KernelDigest = strings.Repeat("b", 64)
	writeManifest(wrong)
	if checked, err := f.s.VerifyForProfile(ctx, f.p.ID, m.ID); !errors.Is(err, ErrIntegrity) || checked != (Manifest{}) {
		t.Fatal("inconsistent same-revision pin accepted", checked, err)
	}
	wrong = m
	wrong.Revision++
	writeManifest(wrong)
	if checked, err := f.s.VerifyForProfile(ctx, f.p.ID, m.ID); !errors.Is(err, ErrInvalid) || checked != (Manifest{}) {
		t.Fatal("future backup revision accepted", checked, err)
	}
	writeManifest(m)
	if checked, err := f.s.VerifyForProfile(ctx, f.p.ID, m.ID); err != nil || checked != m {
		t.Fatal("original fixture not restored", checked, err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if checked, err := f.s.VerifyForProfile(cancelled, f.p.ID, m.ID); !errors.Is(err, context.Canceled) || checked != (Manifest{}) {
		t.Fatal("cancelled verify returned a receipt", checked, err)
	}
}

func TestArchivedProfileAllowsExistingPrivateBackupVerificationOnly(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "archive-fixture"), []byte("retained synthetic payload"))
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	arch, e := f.db.SetProfileArchived(ctx, f.p.ID, f.p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	called := false
	if e = f.s.WithStopped(ctx, f.p.ID, arch.Revision, func(*Stopped) error { called = true; return nil }); !errors.Is(e, profiledb.ErrProfileArchived) || called {
		t.Fatal(e, called)
	}
	if got, e := f.s.Create(ctx, f.p.ID, arch.Revision); got != (Manifest{}) || !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(got, e)
	}
	if got, e := f.s.StageRestore(ctx, m.ID, f.p.ID, arch.Revision); got != (StagedRestore{}) || !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(got, e)
	}
	if got, e := f.s.VerifyForProfile(ctx, f.p.ID, m.ID); e != nil || got != m {
		t.Fatal(got, e)
	}
	rows, e := f.s.Inventory(ctx)
	if e != nil || len(rows) != 1 || rows[0].ID != m.ID {
		t.Fatal(rows, e)
	}
	dirEmpty(t, f.s, restoreDir)
	checkText(t, filepath.Join(f.data, "archive-fixture"), "retained synthetic payload")
}
