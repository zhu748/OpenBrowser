package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

// First scan observes an empty synthetic store and returns after an ordinary
// BeginKernelInstall has published. A second scan can see the new install.
type inventoryPublicationFixture struct {
	installFixture
	scanning chan struct{}
	release  chan struct{}
	current  kernels.Installed
	calls    int
}

func (f *inventoryPublicationFixture) InstalledVersionsContext(ctx context.Context) ([]kernels.Installed, error) {
	f.calls++
	if f.calls == 1 {
		close(f.scanning)
		select {
		case <-f.release:
			return []kernels.Installed{}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return []kernels.Installed{f.current}, nil
}

func TestInventoryDoesNotRepublishEarlierEmptySnapshot(t *testing.T) {
	v := testRelease("v159.0", false)
	a := NewApp(catalogFixture{[]kernels.Version{v}})
	defer a.shutdown(context.Background())
	fixture := &inventoryPublicationFixture{installFixture: installFixture{started: make(chan string, 1), finish: make(chan struct{})}, scanning: make(chan struct{}), release: make(chan struct{}), current: kernels.Installed{Ref: kernels.InstallRef{Kernel: v.Kernel, SHA256: v.Asset.SHA256}, Tag: v.Tag, Integrity: "verified"}}
	a.tasks.store = fixture
	type result struct {
		rows []InstalledKernel
		err  error
	}
	done := make(chan result, 2)
	read := func() { rows, err := a.ListInstalledKernels(); done <- result{rows, err} }
	go read()
	<-fixture.scanning
	go read()
	deadline := time.Now().Add(3 * time.Second)
	for {
		a.tasks.mu.Lock()
		joined := a.tasks.inventory != nil && a.tasks.inventory.waiters == 1
		a.tasks.mu.Unlock()
		if joined {
			break
		}
		if !time.Now().Before(deadline) {
			t.Fatal("inventory requests did not coalesce")
		}
		time.Sleep(time.Millisecond)
	}
	job, err := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, false)
	if err != nil {
		t.Fatal(err)
	}
	<-fixture.started
	close(fixture.finish)
	waitStatus(t, a, job.ID, "installed")
	close(fixture.release)
	for i := 0; i < 2; i++ {
		r := <-done
		if r.rows != nil || !errors.Is(r.err, errKernelInventoryChanged) {
			t.Fatalf("superseded scan looked authoritative: %+v, %v", r.rows, r.err)
		}
	}
	rows, err := a.ListInstalledKernels()
	if err != nil || len(rows) != 1 || rows[0].SHA256 != v.Asset.SHA256 || rows[0].Tag != v.Tag || fixture.calls != 2 {
		t.Fatalf("explicit reread did not observe one verified install: %v %v", rows, err)
	}
}
