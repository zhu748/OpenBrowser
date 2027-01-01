package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

type executableFixture struct {
	profileInstallFixture
	checked    int
	checkedErr error
	exe        string
}

func (s *executableFixture) Inspect(ref kernels.InstallRef) (kernels.Installed, error) {
	if s.err != nil {
		return kernels.Installed{}, s.err
	}
	return s.installed, nil
}
func (s *executableFixture) CheckedExecutable(ctx context.Context, ref kernels.InstallRef) (string, error) {
	s.checked++
	if s.checkedErr != nil {
		return "", s.checkedErr
	}
	if s.err != nil {
		return "", s.err
	}
	return s.exe, nil
}

type processFixture struct {
	calls    int
	spec     processes.LaunchSpec
	stopped  string
	closed   bool
	statuses []processes.Status
	startErr error
	stopErr  error
}

func (s *processFixture) Start(ctx context.Context, spec processes.LaunchSpec) (processes.Status, error) {
	s.calls++
	s.spec = spec
	if s.startErr != nil {
		return processes.Status{}, s.startErr
	}
	return processes.Status{ProfileID: spec.ProfileID, Family: spec.Family, State: processes.Running, PID: 123, StartedAt: time.Now()}, nil
}
func (s *processFixture) Stop(_ context.Context, id string) error { s.stopped = id; return s.stopErr }
func (s *processFixture) Shutdown(context.Context) error          { s.closed = true; return nil }
func (s *processFixture) List() []processes.Status                { return s.statuses }
func TestPreviewLaunchUsesOnlyPinnedVerifiedPaths(t *testing.T) {
	store, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	digest := strings.Repeat("a", 64)
	p, e := store.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: "158.0.8127.107", KernelDigest: digest})
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = store
	f := &executableFixture{profileInstallFixture: profileInstallFixture{installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: digest}, Tag: "wrong"}}, exe: filepath.Join(t.TempDir(), "test-fixture")}
	a.tasks.store = f
	manager := &processFixture{}
	a.processes.manager = manager
	defer a.shutdown(context.Background())
	if _, err := a.StartPreviewProfile(p.ID, p.Revision+1); !errors.Is(err, profiledb.ErrStale) {
		t.Fatalf("wrong stale error %v", err)
	}
	if _, err := a.StartPreviewProfile(p.ID, p.Revision); err == nil {
		t.Fatal("mismatched version accepted")
	}
	if f.checked != 0 || manager.calls != 0 {
		t.Fatal("unsafe path checked/launched")
	}
	f.installed.Tag = p.Version
	v, err := a.StartPreviewProfile(p.ID, p.Revision)
	if err != nil || v.State != "running" || manager.calls != 1 {
		t.Fatalf("%+v %v", v, err)
	}
	data, err := store.PrepareDataDir(p.ID, p.Revision)
	if err != nil || manager.spec.DataDir != data || manager.spec.Executable != f.exe || manager.spec.ProfileID != p.ID {
		t.Fatalf("incorrect launch binding: %+v %v", manager.spec, err)
	}
	if e := a.StopPreviewProfile(p.ID); e != nil || manager.stopped != p.ID {
		t.Fatalf("stop mismatch %v", e)
	}
	a.shutdown(context.Background())
	if !manager.closed {
		t.Fatal("manager not closed on shutdown")
	}
}

func TestPersistentRecoveryMarkerWithoutPIDBlocksUnknownOldProfile(t *testing.T) {
	s, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	p, e := s.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic recovery", Family: profiledb.Chromium, Version: "158.0.8127.107", KernelDigest: strings.Repeat("a", 64)})
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	defer a.shutdown(context.Background())
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker := filepath.Join(dir, ".openbrowser-supervisor.pending")
	if e = os.WriteFile(marker, []byte("synthetic recovery"), 0600); e != nil {
		t.Fatal(e)
	}
	rows, e := a.ListPreviewRecoveries()
	if e != nil || len(rows) != 1 || rows[0].ProfileID != p.ID || rows[0].State != "required" {
		t.Fatalf("%+v %v", rows, e)
	}
	manager := &processFixture{statuses: []processes.Status{{ProfileID: p.ID, State: processes.Running}}}
	a.processes.manager = manager
	rows, e = a.ListPreviewRecoveries()
	if e != nil || len(rows) != 0 {
		t.Fatalf("owned active marker not omitted: %+v %v", rows, e)
	}
	manager.statuses[0].State = processes.Failed
	manager.statuses[0].CleanupUnconfirmed = true
	if e = os.Remove(marker); e != nil {
		t.Fatal(e)
	}
	rows, e = a.ListPreviewRecoveries()
	if e != nil || len(rows) != 1 || rows[0].State != "required" {
		t.Fatalf("unconfirmed cleanup lost: %+v %v", rows, e)
	}
}

func TestPreviewLaunchPathRefusalIsPublicAndNeverAdmitsProcess(t *testing.T) {
	store, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	digest := strings.Repeat("a", 64)
	p, e := store.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: "158.0.8127.107", KernelDigest: digest})
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = store
	defer a.shutdown(context.Background())
	install := kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: digest}, Tag: p.Version}
	internal := &kernels.LaunchPathError{Diagnostics: kernels.LaunchPathDiagnostics{Assessment: "path_budget_exceeded", Limit: 260, RequiredReduction: 5, ActualPathOverBudget: true, Entries: []kernels.LaunchPathEntry{{Role: "assembly_manifest", RelativePath: "158.0.8127.107.manifest", UnitsWithNUL: 265}}}}
	f := &executableFixture{profileInstallFixture: profileInstallFixture{installed: install}, checkedErr: fmt.Errorf("private diagnostic C:\\Users\\SECRET_OWNER\\kernel: %w", internal)}
	a.tasks.store = f
	manager := &processFixture{}
	a.processes.manager = manager
	view, err := a.StartPreviewProfile(p.ID, p.Revision)
	if !errors.Is(err, errPreviewLaunchPathTooLong) || err.Error() != "preview_launch_path_too_long" || view != (ProfileProcessView{}) {
		t.Fatal(view, err)
	}
	if f.checked != 1 || manager.calls != 0 || manager.stopped != "" {
		t.Fatal("blocked launch was admitted or retried", f.checked, manager.calls)
	}
	actual, e := store.GetProfile(p.ID)
	if e != nil || actual != p {
		t.Fatal("blocked launch changed persisted profile", actual, e)
	}
	dir, e := store.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	files, e := os.ReadDir(dir)
	if e != nil || len(files) != 0 {
		t.Fatal("refusal touched the profile directory", files, e)
	}
}
func TestPreviewLaunchErrorMappingMatchesOnlyTypedKernelRejection(t *testing.T) {
	unrelated := errors.New("preview_launch_path_too_long was mentioned in an unrelated diagnostic")
	if got := publicPreviewLaunchError(unrelated); got != errPreviewLaunchUnavailable {
		t.Fatal(got)
	}
	if got := publicPreviewLaunchError(fmt.Errorf("nested: %w", kernels.ErrLaunchPathTooLong)); got != errPreviewLaunchPathTooLong {
		t.Fatal(got)
	}
}

func TestProcessBindingProjectsOnlyStaticErrorsAndNeverInventsObservation(t *testing.T) {
	store, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = store
	defer a.shutdown(context.Background())
	digest := strings.Repeat("a", 64)
	p, e := store.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: digest})
	if e != nil {
		t.Fatal(e)
	}
	f := &executableFixture{
		profileInstallFixture: profileInstallFixture{installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: digest}, Tag: p.Version}},
		exe:                   filepath.Join(t.TempDir(), "fixture"),
	}
	a.tasks.store = f
	manager := &processFixture{}
	a.processes.manager = manager
	// Distinguish an unknown inspection failure from a known, wrapped
	// preflight refusal. Neither can enter the process manager.
	f.err = privatePathFailure()
	if got, err := a.StartPreviewProfile(p.ID, p.Revision); got != (ProfileProcessView{}) || err != errPreviewLaunchUnavailable || manager.calls != 0 {
		t.Fatal(got, err, manager.calls)
	}
	f.err = nil
	for _, tt := range []struct{ input, want error }{
		{privatePathFailure(), errPreviewLaunchUnavailable},
		{wrappedPrivateFailure(context.Canceled), context.Canceled},
		{wrappedPrivateFailure(context.DeadlineExceeded), context.DeadlineExceeded},
		{wrappedPrivateFailure(kernels.ErrIntegrity), kernels.ErrIntegrity},
		{wrappedPrivateFailure(kernels.ErrLaunchPathTooLong), errPreviewLaunchPathTooLong},
	} {
		f.checkedErr = tt.input
		if got, err := a.StartPreviewProfile(p.ID, p.Revision); got != (ProfileProcessView{}) || err != tt.want || manager.calls != 0 {
			t.Fatal(got, err, manager.calls)
		}
	}
	f.checkedErr = nil
	for i, tt := range []struct{ input, want error }{
		{privatePathFailure(), errPreviewLaunchUnavailable},
		{wrappedPrivateFailure(processes.ErrBusy), processes.ErrBusy},
		{wrappedPrivateFailure(processes.ErrLeaseChanged), processes.ErrLeaseChanged},
		{wrappedPrivateFailure(processes.ErrElevatedBrowserHost), processes.ErrElevatedBrowserHost},
		{wrappedPrivateFailure(processes.ErrRecoveryRequired), processes.ErrRecoveryRequired},
		{wrappedPrivateFailure(context.Canceled), context.Canceled},
		{wrappedPrivateFailure(kernels.ErrLaunchPathTooLong), errPreviewLaunchUnavailable},
	} {
		manager.startErr = tt.input
		if got, err := a.StartPreviewProfile(p.ID, p.Revision); got != (ProfileProcessView{}) || err != tt.want || manager.calls != i+1 {
			t.Fatal(got, err, manager.calls)
		}
	}
	for _, tt := range []struct{ input, want error }{
		{privatePathFailure(), errPreviewStopUnavailable},
		{wrappedPrivateFailure(processes.ErrRecoveryRequired), processes.ErrRecoveryRequired},
		{wrappedPrivateFailure(context.Canceled), context.Canceled},
		{wrappedPrivateFailure(context.DeadlineExceeded), context.DeadlineExceeded},
		{nil, nil},
	} {
		manager.stopErr = tt.input
		if err := a.StopPreviewProfile(p.ID); err != tt.want || manager.stopped != p.ID {
			t.Fatal(err, manager.stopped)
		}
	}
	// Shutdown cancellation is still exact and admits no additional start.
	calls := manager.calls
	a.cancel()
	if _, err := a.StartPreviewProfile(p.ID, p.Revision); err != context.Canceled || manager.calls != calls {
		t.Fatal(err, manager.calls)
	}
	if rows, err := a.ListPreviewRecoveries(); rows != nil || err != context.Canceled {
		t.Fatal(rows, err)
	}
}

func TestProcessViewPreservesObservedCleanupStatusWithoutRawDetail(t *testing.T) {
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	now := time.Now().UTC()
	status := processes.Status{
		ProfileID: strings.Repeat("a", 32), State: processes.Failed, PID: 12345, ExitCode: 9,
		StartedAt: now.Add(-time.Second), EndedAt: now, CleanupUnconfirmed: true,
		Detail: privatePathFailure().Error(),
	}
	manager := &processFixture{statuses: []processes.Status{status}}
	a.processes.manager = manager
	rows := a.ListPreviewProcesses()
	if len(rows) != 1 {
		t.Fatal(rows)
	}
	got := rows[0]
	if !got.CleanupUnconfirmed || got.State != "failed" || got.PID != status.PID || got.ProfileID != status.ProfileID || got.ExitCode != status.ExitCode || got.StartedAt != status.StartedAt.Format(time.RFC3339Nano) || got.EndedAt != status.EndedAt.Format(time.RFC3339Nano) || got.Detail != processes.ErrRecoveryRequired.Error() {
		t.Fatal(got)
	}
	manager.statuses[0].CleanupUnconfirmed = false
	ordinary := a.ListPreviewProcesses()
	if len(ordinary) != 1 || ordinary[0].CleanupUnconfirmed || ordinary[0].State != "failed" || ordinary[0].Detail == "" {
		t.Fatal(ordinary)
	}
	raw, _ := json.Marshal(append(rows, ordinary...))
	if strings.Contains(string(raw), kernelPrivateFixture) || strings.Contains(string(raw), "/private/") {
		t.Fatal("private diagnostic escaped process projection")
	}
}
