package main

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestKernelReferencesExistingTrustedStores(t *testing.T) {
	digest := strings.Repeat("a", 64)
	tag := "145.0.12.9"
	ref := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: digest}
	fixture := &capabilityInventoryFixture{check: func(_ context.Context, r kernels.InstallRef) (kernels.Installed, error) {
		return syntheticCapabilityInstalled(r, tag, strings.Repeat("b", 64)), nil
	}}
	// Register the temp root before the app shutdown hook. Cleanup is LIFO;
	// Windows must release the real store/lock handles before TempDir removal.
	root := filepath.Join(t.TempDir(), "profiles")
	created := false
	t.Cleanup(func() {
		if !created {
			return
		}
		reopened, err := profiledb.Open(root)
		if err != nil {
			t.Errorf("profile lock was not released on app shutdown: %v", err)
			return
		}
		defer func() {
			if err := reopened.Close(); err != nil {
				t.Error("close reopened fixture:", err)
			}
		}()
		if !t.Failed() {
			counts, err := reopened.CountKernelReferences(context.Background(), profiledb.KernelPin{Family: profiledb.Chromium, Version: tag, KernelDigest: digest})
			if err != nil || counts != (profiledb.KernelReferences{Active: 1, Archived: 1}) {
				t.Errorf("reopen lost reference counts: %+v, %v", counts, err)
			}
		}
	})
	a := capabilitiesAppFixture(t, fixture)
	if got := a.GetPreviewKernelReferences(string(ref.Kernel), tag, digest); got.Status != "unavailable" || got.Counts != nil || len(fixture.calls) != 0 || a.profiles.store != nil {
		t.Fatal(got)
	}
	db, e := profiledb.Open(root)
	if e != nil {
		t.Fatal(e)
	}
	a.profiles.store = db
	created = true
	for i := 0; i < 2; i++ {
		p, e := db.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: tag, KernelDigest: digest})
		if e != nil {
			t.Fatal(e)
		}
		if i == 1 {
			if _, e = db.SetProfileArchived(context.Background(), p.ID, p.Revision, true); e != nil {
				t.Fatal(e)
			}
		}
	}
	if got := a.GetPreviewKernelReferences(string(ref.Kernel), tag, digest); got.Status != "ready" || got.Counts == nil || *got.Counts != (profiledb.KernelReferences{Active: 1, Archived: 1}) || got.Kernel != string(ref.Kernel) || got.Tag != tag || got.SHA256 != digest {
		t.Fatal(got)
	}
	if got := a.GetPreviewKernelReferences(string(ref.Kernel), "145.0.12.8", digest); got.Status != "unavailable" || got.Counts != nil {
		t.Fatal(got)
	}
	if got := a.GetPreviewKernelReferences(string(ref.Kernel), tag, strings.Repeat("c", 64)); got.Status != "ready" || got.Counts == nil || *got.Counts != (profiledb.KernelReferences{}) {
		t.Fatal(got)
	}
	fixture.check = func(_ context.Context, r kernels.InstallRef) (kernels.Installed, error) {
		r.SHA256 = strings.Repeat("d", 64)
		return syntheticCapabilityInstalled(r, tag, strings.Repeat("b", 64)), nil
	}
	if got := a.GetPreviewKernelReferences(string(ref.Kernel), tag, digest); got.Status != "unavailable" || got.Counts != nil {
		t.Fatal(got)
	}
	fixture.check = func(_ context.Context, r kernels.InstallRef) (kernels.Installed, error) {
		return syntheticCapabilityInstalled(r, tag, strings.Repeat("b", 64)), nil
	}
	a.tasks.mu.Lock()
	a.tasks.blocked[ref] = struct{}{}
	a.tasks.mu.Unlock()
	if got := a.GetPreviewKernelReferences(string(ref.Kernel), tag, digest); got.Status != "unavailable" || got.Counts != nil {
		t.Fatal(got)
	}
	a.tasks.mu.Lock()
	delete(a.tasks.blocked, ref)
	a.tasks.mu.Unlock()
	if got := a.GetPreviewKernelReferences("bad", tag, digest); got.Status != "invalid" || got.Counts != nil {
		t.Fatal(got)
	}
	a.profiles.operations.Lock()
	got := a.GetPreviewKernelReferences(string(ref.Kernel), tag, digest)
	a.profiles.operations.Unlock()
	if got.Status != "busy" || got.Counts != nil {
		t.Fatal(got)
	}
	fixture.check = func(_ context.Context, r kernels.InstallRef) (kernels.Installed, error) {
		a.tasks.mu.Lock()
		a.tasks.cacheGeneration++
		a.tasks.mu.Unlock()
		return syntheticCapabilityInstalled(r, tag, strings.Repeat("b", 64)), nil
	}
	if got := a.GetPreviewKernelReferences(string(ref.Kernel), tag, digest); got.Status != "changed" || got.Counts != nil {
		t.Fatal(got)
	}
}
