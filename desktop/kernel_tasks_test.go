package main

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

type catalogFixture struct{ values []kernels.Version }

func (s catalogFixture) List(context.Context, kernels.KernelID, kernels.Platform) ([]kernels.Version, error) {
	return s.values, nil
}

type installFixture struct {
	started chan string
	finish  chan struct{}
	vals    []kernels.Installed
}

func (s *installFixture) InstalledVersionsContext(context.Context) ([]kernels.Installed, error) {
	return s.vals, nil
}
func (s *installFixture) Install(ctx context.Context, v kernels.Version, notify kernels.Progress) (kernels.Installed, error) {
	notify(5, 10)
	s.started <- v.Tag
	select {
	case <-ctx.Done():
		return kernels.Installed{}, ctx.Err()
	case <-s.finish:
		notify(10, 10)
		return kernels.Installed{Tag: v.Tag, Ref: kernels.InstallRef{Kernel: v.Kernel, SHA256: v.Asset.SHA256}, Integrity: "verified"}, nil
	}
}
func testRelease(tag string, beta bool) kernels.Version {
	return kernels.Version{Kernel: kernels.Camoucat, Tag: tag, Prerelease: beta, Asset: kernels.Asset{SHA256: strings.Repeat("a", 64), Size: 10}}
}
func newTaskApp(vs ...kernels.Version) (*App, *installFixture) {
	a := NewApp(catalogFixture{vs})
	f := &installFixture{started: make(chan string, 3), finish: make(chan struct{})}
	a.tasks.store = f
	return a, f
}
func waitStatus(t *testing.T, a *App, id, state string) {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		j, err := a.GetKernelInstallStatus(id)
		if err != nil {
			t.Fatal(err)
		}
		if j.State == state {
			return
		}
		select {
		case <-deadline:
			t.Fatalf("state = %+v want %s", j, state)
		case <-time.After(5 * time.Millisecond):
		}
	}
}
func TestInstallRequiresMatchingDigestAndExplicitBeta(t *testing.T) {
	v := testRelease("v1-beta.1", true)
	a, f := newTaskApp(v)
	defer a.shutdown(context.Background())
	if _, err := a.BeginKernelInstall(string(v.Kernel), v.Tag, strings.Repeat("b", 64), true); err == nil {
		t.Fatal("changed digest accepted")
	}
	if _, err := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false); err == nil {
		t.Fatal("implicit beta accepted")
	}
	select {
	case <-f.started:
		t.Fatal("unexpected install")
	default:
	}
	j, err := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, true)
	if err != nil {
		t.Fatal(err)
	}
	<-f.started
	close(f.finish)
	waitStatus(t, a, j.ID, "installed")
}
func TestKernelInstallLimitsCancellationAndShutdown(t *testing.T) {
	v1, v2, v3 := testRelease("v1", false), testRelease("v2", false), testRelease("v3", false)
	v2.Asset.SHA256, v3.Asset.SHA256 = strings.Repeat("b", 64), strings.Repeat("c", 64)
	alias := v1
	alias.Tag = "v1-alias" // different tag cannot admit the same immutable install generation
	a, f := newTaskApp(v1, v2, v3, alias)
	j1, err := a.BeginKernelInstall(string(v1.Kernel), v1.Tag, v1.Asset.SHA256, false)
	if err != nil {
		t.Fatal(err)
	}
	<-f.started
	if _, err = a.BeginKernelInstall(string(v1.Kernel), v1.Tag, v1.Asset.SHA256, false); err == nil {
		t.Fatal("duplicate admitted")
	}
	if _, err = a.BeginKernelInstall(string(alias.Kernel), alias.Tag, alias.Asset.SHA256, false); err == nil {
		t.Fatal("same generation under another tag admitted")
	}
	j2, err := a.BeginKernelInstall(string(v2.Kernel), v2.Tag, v2.Asset.SHA256, false)
	if err != nil {
		t.Fatal(err)
	}
	<-f.started
	if _, err = a.BeginKernelInstall(string(v3.Kernel), v3.Tag, v3.Asset.SHA256, false); err == nil {
		t.Fatal("unbounded tasks admitted")
	}
	if _, err = a.CancelKernelInstall(j1.ID); err != nil {
		t.Fatal(err)
	}
	waitStatus(t, a, j1.ID, "cancelled")
	a.shutdown(context.Background())
	waitStatus(t, a, j2.ID, "cancelled")
	if _, err = a.BeginKernelInstall(string(v3.Kernel), v3.Tag, v3.Asset.SHA256, false); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected stopped application, got %v", err)
	}
}
func TestInventoryDoesNotExposeExecutablePaths(t *testing.T) {
	a, f := newTaskApp()
	defer a.shutdown(context.Background())
	f.vals = []kernels.Installed{{Ref: kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: "abc"}, Tag: "v1", Executable: "private", Integrity: "verified"}}
	got, err := a.ListInstalledKernels()
	if err != nil || len(got) != 1 || got[0].Tag != "v1" || got[0].SHA256 != "abc" {
		t.Fatalf("%+v %v", got, err)
	}
}

type inventoryFixture struct {
	installFixture
	started chan struct{}
	release chan struct{}
	calls   atomic.Int32
}

func (s *inventoryFixture) InstalledVersionsContext(ctx context.Context) ([]kernels.Installed, error) {
	if s.calls.Add(1) == 1 {
		close(s.started)
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-s.release:
		return []kernels.Installed{}, nil
	}
}
func TestInFlightInventoryVerificationIsCoalesced(t *testing.T) {
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	f := &inventoryFixture{started: make(chan struct{}), release: make(chan struct{})}
	a.tasks.store = f
	done := make(chan error, 2)
	go func() { _, err := a.ListInstalledKernels(); done <- err }()
	<-f.started
	// Keep the first full-tree read blocked while the second waiter enters.
	go func() { _, err := a.ListInstalledKernels(); done <- err }()
	deadline := time.After(3 * time.Second)
	for {
		a.tasks.mu.Lock()
		ready := a.tasks.inventory != nil && a.tasks.inventory.waiters == 1
		a.tasks.mu.Unlock()
		if ready {
			break
		}
		select {
		case <-deadline:
			close(f.release)
			t.Fatal("second inventory waiter did not join")
		case <-time.After(time.Millisecond):
		}
	}
	close(f.release)
	for i := 0; i < 2; i++ {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if n := f.calls.Load(); n != 1 {
		t.Fatalf("duplicate inventory reads: %d", n)
	}
}

type cacheClearFixture struct {
	installFixture
	started chan struct{}
	release chan struct{}
}

func (s *cacheClearFixture) Clear(ctx context.Context) (int, []string, error) {
	close(s.started)
	select {
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	case <-s.release:
		return 1, nil, nil
	}
}

func TestCacheClearBlocksConcurrentInstall(t *testing.T) {
	v := testRelease("v1", false)
	a := NewApp(catalogFixture{[]kernels.Version{v}})
	defer a.shutdown(context.Background())
	f := &cacheClearFixture{
		installFixture: installFixture{started: make(chan string, 1), finish: make(chan struct{})},
		started:        make(chan struct{}),
		release:        make(chan struct{}),
	}
	a.tasks.store = f
	done := make(chan KernelCacheClearReceipt, 1)
	go func() {
		r, _ := a.ClearPreviewKernelCache()
		done <- r
	}()
	<-f.started
	if _, err := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false); !errors.Is(err, errKernelBusy) {
		close(f.release)
		t.Fatalf("expected errKernelBusy during cache clear, got %v", err)
	}
	close(f.release)
	if r := <-done; r.Status != "cleared" || r.Removed != 1 {
		t.Fatalf("unexpected clear receipt: %+v", r)
	}
	j, err := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false)
	if err != nil {
		t.Fatalf("install should succeed after clear completes: %v", err)
	}
	_, _ = a.CancelKernelInstall(j.ID)
	waitStatus(t, a, j.ID, "cancelled")
}
