package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/profileversions"
)

const kernelPrivateFixture = "synthetic-kernel-private-path-and-token"

func privatePathFailure() error {
	return &os.PathError{Op: "open", Path: "/private/" + kernelPrivateFixture, Err: errors.New("synthetic I/O failure")}
}

func wrappedPrivateFailure(err error) error {
	return errors.Join(fmt.Errorf("wrapped local operation: %w", err), privatePathFailure())
}

func TestKernelVersionBoundaryStaticErrors(t *testing.T) {
	for _, tt := range []struct {
		name     string
		mapError func(error) error
		fallback error
		known    []error
	}{
		{"catalog", kernelCatalogBoundaryError, errKernelCatalogUnavailable, []error{kernels.ErrCatalogRateLimited, kernels.ErrCatalogReleaseChanged}},
		{"kernel store", kernelStoreBoundaryError, errKernelStoreUnavailable, []error{kernels.ErrDurabilityUncertain, kernels.ErrIntegrity, kernels.ErrReleaseIdentityConflict, os.ErrPermission, os.ErrNotExist}},
		{"kernel install", kernelInstallBoundaryError, errKernelInstallUnavailable, []error{kernels.ErrIntegrity, kernels.ErrDurabilityUncertain, kernels.ErrReleaseIdentityConflict, errKernelGenerationMismatch}},
		{"profile version", previewVersionBoundaryError, errPreviewVersionUnavailable, []error{
			profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrBusy, profiledb.ErrCorrupt,
			profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, profiledb.ErrCandidateValidation, profiledb.ErrCandidatePending,
			profileversions.ErrDirection, profileversions.ErrPrerelease, profileversions.ErrInvalid,
			profilebackup.ErrPublicationUnconfirmed, profilebackup.ErrDurabilityUncertain, profilebackup.ErrIntegrity, profilebackup.ErrChanged,
			profilebackup.ErrUnsafe, profilebackup.ErrCapacity, profilebackup.ErrInvalid,
			processes.ErrBusy, processes.ErrLeaseChanged, processes.ErrRecoveryRequired, kernels.ErrIntegrity,
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := tt.mapError(nil); got != nil {
				t.Fatalf("nil became %v", got)
			}
			if got := tt.mapError(privatePathFailure()); got != tt.fallback {
				t.Fatalf("unknown I/O error leaked or misclassified: %v", got)
			}
			for _, e := range append(tt.known, context.Canceled, context.DeadlineExceeded) {
				if got := tt.mapError(wrappedPrivateFailure(e)); got != e {
					t.Fatalf("known error %v became %v", e, got)
				}
			}
			if tt.name != "catalog" {
				if got := tt.mapError(wrappedPrivateFailure(kernels.ErrLaunchPathTooLong)); got != errPreviewLaunchPathTooLong {
					t.Fatalf("actionable path refusal lost: %v", got)
				}
			}
		})
	}
}

type redactedKernelStoreFixture struct {
	rows          []kernels.Installed
	inventoryErr  error
	installErr    error
	installResult kernels.Installed
}

func (s *redactedKernelStoreFixture) InstalledVersionsContext(context.Context) ([]kernels.Installed, error) {
	return s.rows, s.inventoryErr
}
func (s *redactedKernelStoreFixture) Install(_ context.Context, v kernels.Version, notify kernels.Progress) (kernels.Installed, error) {
	notify(v.Asset.Size, v.Asset.Size)
	return s.installResult, s.installErr
}

func TestKernelTaskBoundaryRedactsCatalogTransportFailure(t *testing.T) {
	err := &url.Error{Op: "Get", URL: "https://synthetic.invalid/?" + kernelPrivateFixture, Err: privatePathFailure()}
	a := NewApp(&testCatalog{err: err})
	defer a.shutdown(context.Background())
	v := testRelease("v1.0", false)
	if job, got := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false); got != errKernelCatalogUnavailable || job.ID != "" {
		t.Fatalf("unsafe catalog failure: %+v %v", job, got)
	}
	if len(a.tasks.jobs) != 0 {
		t.Fatal("catalog failure admitted an installation")
	}
	// Browse and install revalidation return only code-owned retry guidance.
	for _, reason := range []error{kernels.ErrCatalogRateLimited, kernels.ErrCatalogReleaseChanged} {
		a.catalog = &testCatalog{err: wrappedPrivateFailure(reason)}
		if rows, got := a.ListKernelVersions(string(v.Kernel)); rows != nil || got != reason {
			t.Fatal("catalog state classification lost", got)
		}
		if job, got := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false); got != reason || job.ID != "" || len(a.tasks.jobs) != 0 {
			t.Fatal("unusable catalog created install job", got)
		}
	}
	// A wrapped request cancellation has its standard semantic result.
	a.catalog = &testCatalog{err: wrappedPrivateFailure(context.Canceled)}
	if _, got := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false); got != context.Canceled {
		t.Fatalf("cancel was not preserved: %v", got)
	}
}

func TestKernelTaskInventoryPreservesStatesButRedactsDiagnostics(t *testing.T) {
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	store := &redactedKernelStoreFixture{}
	a.tasks.store = store
	for i, state := range []string{"verified", "corrupt", "unverified", "unknown"} {
		store.rows = append(store.rows, kernels.Installed{
			Ref: kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: strings.Repeat(fmt.Sprint(i), 64)},
			Tag: fmt.Sprintf("v1.%d", i), Integrity: state, PrereleaseKnown: true, Prerelease: i == 1,
			Diagnostic: privatePathFailure().Error(), Executable: kernelPrivateFixture,
		})
	}
	rows, e := a.ListInstalledKernels()
	if e != nil || len(rows) != len(store.rows) {
		t.Fatalf("inventory lost rows: %v %v", rows, e)
	}
	for i, v := range rows {
		want := store.rows[i]
		if v.Tag != want.Tag || v.Kernel != string(want.Ref.Kernel) || v.SHA256 != want.Ref.SHA256 || v.State != want.Integrity || !v.PrereleaseKnown || v.Prerelease != want.Prerelease || (v.State == "verified") != (v.Error == "") {
			t.Fatalf("inventory row changed semantics: %+v", v)
		}
	}
	raw, _ := json.Marshal(rows)
	if strings.Contains(string(raw), kernelPrivateFixture) || strings.Contains(string(raw), "/private/") {
		t.Fatal("inventory leaked private diagnostics")
	}
	for _, tt := range []struct{ err, want error }{
		{privatePathFailure(), errKernelStoreUnavailable},
		{wrappedPrivateFailure(context.DeadlineExceeded), context.DeadlineExceeded},
		{wrappedPrivateFailure(kernels.ErrIntegrity), kernels.ErrIntegrity},
	} {
		store.inventoryErr = tt.err
		if got, e := a.ListInstalledKernels(); got != nil || e != tt.want {
			t.Fatalf("inventory failure was not sanitized: %v %v", got, e)
		}
	}
}

func TestKernelTaskTerminalStateRetainsSanitizedCause(t *testing.T) {
	v := testRelease("v1.0", false)
	for _, tt := range []struct {
		name, state      string
		input, projected error
	}{
		{"raw failure", "failed", privatePathFailure(), errKernelInstallUnavailable},
		{"integrity", "failed", wrappedPrivateFailure(kernels.ErrIntegrity), kernels.ErrIntegrity},
		{"identity conflict", "failed", wrappedPrivateFailure(kernels.ErrReleaseIdentityConflict), kernels.ErrReleaseIdentityConflict},
		{"launch path", "failed", wrappedPrivateFailure(kernels.ErrLaunchPathTooLong), errPreviewLaunchPathTooLong},
		{"known publication, uncertain durability", "published_unconfirmed", errors.Join(wrappedPrivateFailure(kernels.ErrDurabilityUncertain), context.Canceled), kernels.ErrDurabilityUncertain},
		{"unconfirmed publication", "publication_unconfirmed", errors.Join(wrappedPrivateFailure(kernels.ErrInstallPublicationUnconfirmed), context.Canceled), kernels.ErrInstallPublicationUnconfirmed},
		{"cancel", "cancelled", wrappedPrivateFailure(context.Canceled), nil},
		{"transport deadline", "failed", wrappedPrivateFailure(context.DeadlineExceeded), context.DeadlineExceeded},
		{"mismatched success", "failed", nil, errKernelGenerationMismatch},
	} {
		t.Run(tt.name, func(t *testing.T) {
			a := NewApp(catalogFixture{[]kernels.Version{v}})
			defer a.shutdown(context.Background())
			f := &redactedKernelStoreFixture{installErr: tt.input}
			if tt.state == "published_unconfirmed" {
				f.installResult = kernels.Installed{Ref: kernels.InstallRef{Kernel: v.Kernel, SHA256: v.Asset.SHA256}, Tag: v.Tag, Integrity: "verified"}
			}
			a.tasks.store = f
			job, e := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false)
			if e != nil {
				t.Fatal(e)
			}
			waitStatus(t, a, job.ID, tt.state)
			got, e := a.GetKernelInstallStatus(job.ID)
			if e != nil || got.State != tt.state {
				t.Fatal(got, e)
			}
			want := ""
			if tt.projected != nil {
				want = tt.projected.Error()
			}
			if got.Error != want {
				t.Fatalf("job error %q, want %q", got.Error, want)
			}
			if tt.state == "publication_unconfirmed" || tt.state == "published_unconfirmed" {
				if replay, e := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false); !errors.Is(e, kernels.ErrInstallPublicationUnconfirmed) || replay.ID != "" {
					t.Fatalf("uncertain publication was admitted again: %v %v", replay, e)
				}
			}
			// Cancelling an already terminal or unconfirmed publication must
			// not erase the authoritative outcome.
			cancelled, e := a.CancelKernelInstall(job.ID)
			if e != nil || cancelled != got {
				t.Fatal(cancelled, e)
			}
		})
	}
}

func TestKernelAndVersionBindingsRedactConfigRootFailure(t *testing.T) {
	bad := filepath.Join(t.TempDir(), kernelPrivateFixture)
	if e := os.WriteFile(bad, nil, 0600); e != nil {
		t.Fatal(e)
	}
	switch runtime.GOOS {
	case "linux":
		t.Setenv("XDG_CONFIG_HOME", bad)
	case "windows":
		t.Setenv("APPDATA", bad)
	case "darwin":
		t.Setenv("HOME", bad)
	default:
		t.Skip("config-root environment unsupported")
	}
	v := testRelease("v1.0", false)
	a := NewApp(catalogFixture{[]kernels.Version{v}})
	defer a.shutdown(context.Background())
	if rows, e := a.ListInstalledKernels(); rows != nil || e != errKernelStoreUnavailable {
		t.Fatal(rows, e)
	}
	if job, e := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false); job.ID != "" || e != errKernelStoreUnavailable {
		t.Fatal(job, e)
	}
	if view, e := a.StartPreviewProfile("", 0); view != (ProfileProcessView{}) || e != errPreviewLaunchUnavailable {
		t.Fatal(view, e)
	}
	if recoveries, e := a.ListPreviewRecoveries(); recoveries != nil || e != errPreviewRecoveryUnavailable {
		t.Fatal(recoveries, e)
	}
	if rows, e := a.ListPreviewBackups(""); !reflect.DeepEqual(rows, PreviewBackupList{}) || e != profilebackup.ErrInvalid {
		t.Fatal(rows, e)
	}
	if rows, e := a.ListPreviewBackups(strings.Repeat("a", 32)); !reflect.DeepEqual(rows, PreviewBackupList{}) || e != errPreviewBackupUnavailable {
		t.Fatal(rows, e)
	}
	if receipt, e := a.UpdatePreviewProfileKernel("", 0, string(v.Kernel), v.Asset.SHA256, false); receipt != (PreviewVersionReceipt{}) || e != errPreviewVersionUnavailable {
		t.Fatal(receipt, e)
	}
	if receipt, e := a.StagePreviewProfileRollback("", 0, "", string(v.Kernel), v.Asset.SHA256, false); receipt != (PreviewRollbackStage{}) || e != errPreviewVersionUnavailable {
		t.Fatal(receipt, e)
	}
	if receipt, e := a.ApplyPreviewProfileRollback("", 0, "", "", string(v.Kernel), v.Asset.SHA256, false); receipt != (PreviewVersionReceipt{}) || e != errPreviewVersionUnavailable {
		t.Fatal(receipt, e)
	}
}

type versionFailureFixture struct {
	redactedKernelStoreFixture
	err error
}

func (f *versionFailureFixture) Verify(context.Context, kernels.InstallRef) (kernels.Installed, error) {
	return kernels.Installed{}, f.err
}

func TestProfileVersionBindingsPreserveRefusalAndCurrentGeneration(t *testing.T) {
	db, e := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	a.profiles.store = db
	install := &versionFailureFixture{err: privatePathFailure()}
	a.tasks.store = install
	p, e := db.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: strings.Repeat("a", 64)})
	if e != nil {
		t.Fatal(e)
	}
	digest := strings.Repeat("b", 64)
	id := strings.Repeat("c", 32)
	for _, tt := range []struct{ err, want error }{
		{privatePathFailure(), errPreviewVersionUnavailable},
		{wrappedPrivateFailure(profilebackup.ErrIntegrity), profilebackup.ErrIntegrity},
		{wrappedPrivateFailure(kernels.ErrLaunchPathTooLong), errPreviewLaunchPathTooLong},
		{wrappedPrivateFailure(context.Canceled), context.Canceled},
	} {
		install.err = tt.err
		if receipt, e := a.UpdatePreviewProfileKernel(p.ID, p.Revision, string(kernels.FingerprintChromium), digest, false); receipt != (PreviewVersionReceipt{}) || e != tt.want {
			t.Fatal(receipt, e)
		}
		if receipt, e := a.StagePreviewProfileRollback(p.ID, p.Revision, id, string(kernels.FingerprintChromium), digest, false); receipt != (PreviewRollbackStage{}) || e != tt.want {
			t.Fatal(receipt, e)
		}
		if receipt, e := a.ApplyPreviewProfileRollback(p.ID, p.Revision, id, id, string(kernels.FingerprintChromium), digest, false); receipt != (PreviewVersionReceipt{}) || e != tt.want {
			t.Fatal(receipt, e)
		}
		after, e := db.GetProfile(p.ID)
		if e != nil || !reflect.DeepEqual(after, p) {
			t.Fatal("failure changed profile generation", after, e)
		}
	}
	// A real revision conflict retains its exact known sentinel for the UI,
	// and no verifier or backup activation can bypass the stale revision check.
	if _, e = a.UpdatePreviewProfileKernel(p.ID, p.Revision+1, string(kernels.FingerprintChromium), digest, false); e != profiledb.ErrStale {
		t.Fatal("stale revision was not preserved", e)
	}
}

func TestProfileVersionReceiptRetainsPublicationAndStageDurability(t *testing.T) {
	before := profiledb.Profile{ID: "before"}
	after := profiledb.Profile{ID: "after"}
	backup := profilebackup.Manifest{ID: "backup"}
	for _, tt := range []struct {
		state string
		err   error
	}{
		{"published", wrappedPrivateFailure(context.Canceled)},
		{"published_unconfirmed", wrappedPrivateFailure(profiledb.ErrDurabilityUncertain)},
	} {
		r, e := viewReceipt(profileversions.Receipt{State: tt.state, Before: before, After: after, Backup: backup}, tt.err)
		if e != nil || r.State != tt.state || r.After.ID != after.ID || r.Backup.ID != backup.ID {
			t.Fatal(r, e)
		}
	}
	r, e := viewReceipt(profileversions.Receipt{State: "not_published", Backup: backup}, wrappedPrivateFailure(profilebackup.ErrDurabilityUncertain))
	if r != (PreviewVersionReceipt{}) || e != profilebackup.ErrDurabilityUncertain {
		t.Fatal("backup publication misreported as profile publication", r, e)
	}
	stage, e := viewStageReceipt(profilebackup.StagedRestore{ID: "stage", Backup: backup, TargetRevision: 3}, wrappedPrivateFailure(profilebackup.ErrDurabilityUncertain))
	if e != nil || stage.ID != "stage" || stage.Backup.ID != backup.ID || stage.TargetRevision != 3 || !stage.DurabilityUncertain {
		t.Fatal(stage, e)
	}
	for _, refusal := range []error{profiledb.ErrPublicationUnconfirmed, profilebackup.ErrPublicationUnconfirmed, processes.ErrLeaseChanged} {
		receipt, e := viewReceipt(profileversions.Receipt{State: "not_published", Backup: backup}, wrappedPrivateFailure(refusal))
		if receipt != (PreviewVersionReceipt{}) || e != refusal {
			t.Fatal(receipt, e)
		}
		stage, e := viewStageReceipt(profilebackup.StagedRestore{ID: "uncertain-stage", Backup: backup}, wrappedPrivateFailure(refusal))
		if stage != (PreviewRollbackStage{}) || e != refusal {
			t.Fatal(stage, e)
		}
	}
	stage, e = viewStageReceipt(profilebackup.StagedRestore{}, wrappedPrivateFailure(profilebackup.ErrDurabilityUncertain))
	if stage != (PreviewRollbackStage{}) || e != profilebackup.ErrDurabilityUncertain {
		t.Fatal("missing stage was misreported as published", stage, e)
	}
}
