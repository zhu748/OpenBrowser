package main

import (
	"context"
	"errors"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// KernelRemovalReceipt reports an explicit generation removal.
type KernelRemovalReceipt struct {
	Kernel              string `json:"kernel"`
	SHA256              string `json:"sha256"`
	Removed             bool   `json:"removed"`
	DurabilityUncertain bool   `json:"durabilityUncertain"`
}

var (
	errKernelInUse        = errors.New("kernel generation is referenced by profiles")
	errKernelBusy         = errors.New("a kernel operation is in progress")
	errKernelNotRemovable = errors.New("kernel generation cannot be removed")
)

func familyOf(id kernels.KernelID) profiledb.Family {
	if id == kernels.Camoucat {
		return profiledb.Firefox
	}
	return profiledb.Chromium
}

type remover interface {
	Remove(context.Context, kernels.InstallRef) error
}

// RemovePreviewKernel deletes one installed generation after proving that no
// active or archived profile references it and no kernel operation is in
// flight. The archive cache is left alone.
func (a *App) RemovePreviewKernel(kernel, digest string) (KernelRemovalReceipt, error) {
	id := kernels.KernelID(kernel)
	if (id != kernels.FingerprintChromium && id != kernels.Camoucat) || len(digest) != 64 {
		return KernelRemovalReceipt{}, errKernelNotRemovable
	}
	ref := kernels.InstallRef{Kernel: id, SHA256: digest}
	s, err := a.profileStore()
	if err != nil {
		return KernelRemovalReceipt{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	// Count references by digest over both active and archived records so a
	// generation can never be deleted out from under a profile.
	all, err := s.ListProfiles()
	if err != nil {
		return KernelRemovalReceipt{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	for _, p := range all {
		if p.KernelDigest == digest && p.Family == familyOf(id) {
			return KernelRemovalReceipt{}, errKernelInUse
		}
	}
	t := a.tasks
	t.mu.Lock()
	if a.ctx.Err() != nil || cacheInstallationActive(t) || t.clearing || t.store == nil {
		t.mu.Unlock()
		return KernelRemovalReceipt{}, errKernelBusy
	}
	store := t.store
	t.mu.Unlock()
	r, ok := store.(remover)
	if !ok {
		return KernelRemovalReceipt{}, errKernelNotRemovable
	}
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Minute)
	defer cancel()
	err = r.Remove(ctx, ref)
	switch {
	case err == nil:
		return KernelRemovalReceipt{Kernel: kernel, SHA256: digest, Removed: true}, nil
	case errors.Is(err, kernels.ErrNotFound):
		return KernelRemovalReceipt{}, errKernelNotRemovable
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return KernelRemovalReceipt{}, errKernelBusy
	}
	return KernelRemovalReceipt{}, errKernelNotRemovable
}

// KernelCacheClearReceipt reports a cache clear.
type KernelCacheClearReceipt struct {
	Removed  int      `json:"removed"`
	Failures []string `json:"failures,omitempty"`
	Status   string   `json:"status"`
}

type cacheCleaner interface {
	Clear(context.Context) (int, []string, error)
}

// ClearPreviewKernelCache removes cached archives and partial downloads when
// no installation is running. Installed generations are not affected.
func (a *App) ClearPreviewKernelCache() (KernelCacheClearReceipt, error) {
	t := a.tasks
	t.mu.Lock()
	if a.ctx.Err() != nil {
		t.mu.Unlock()
		return KernelCacheClearReceipt{Status: "unavailable"}, nil
	}
	if cacheInstallationActive(t) || t.clearing || t.store == nil {
		t.mu.Unlock()
		return KernelCacheClearReceipt{Status: "busy"}, nil
	}
	store, cacheGeneration := t.store, t.cacheGeneration
	t.clearing = true
	t.mu.Unlock()
	defer func() {
		t.mu.Lock()
		t.clearing = false
		t.mu.Unlock()
	}()
	c, ok := store.(cacheCleaner)
	if !ok {
		return KernelCacheClearReceipt{Status: "unavailable"}, nil
	}
	ctx, cancel := context.WithTimeout(a.ctx, 2*time.Minute)
	defer cancel()
	removed, failures, err := c.Clear(ctx)
	t.mu.Lock()
	busy := cacheInstallationActive(t) || t.cacheGeneration != cacheGeneration
	t.mu.Unlock()
	if busy || errors.Is(err, context.Canceled) {
		return KernelCacheClearReceipt{Removed: removed, Failures: failures, Status: "busy"}, nil
	}
	if err != nil {
		return KernelCacheClearReceipt{Removed: removed, Failures: failures, Status: "failed"}, nil
	}
	status := "cleared"
	if len(failures) > 0 {
		status = "partial"
	}
	return KernelCacheClearReceipt{Removed: removed, Failures: failures, Status: status}, nil
}

// KernelUpdate is the update state of one kernel family.
type KernelUpdate struct {
	Kernel           string   `json:"kernel"`
	LatestStable     string   `json:"latestStable,omitempty"`
	LatestPrerelease string   `json:"latestPrerelease,omitempty"`
	Installed        []string `json:"installed"`
	UpdateAvailable  bool     `json:"updateAvailable"`
	Status           string   `json:"status"`
}

// CheckKernelUpdates compares the official catalog with the verified
// inventory. Prereleases are reported but never count as an update.
func (a *App) CheckKernelUpdates() ([]KernelUpdate, error) {
	installs, err := a.installStore()
	if err != nil {
		return nil, err
	}
	inventory, ok := installs.(interface {
		InstalledVersionsContext(context.Context) ([]kernels.Installed, error)
	})
	if !ok {
		return nil, errKernelBusy
	}
	out := []KernelUpdate{}
	for _, id := range []kernels.KernelID{kernels.FingerprintChromium, kernels.Camoucat} {
		u := KernelUpdate{Kernel: string(id), Installed: []string{}, Status: "ok"}
		ctx, cancel := context.WithTimeout(a.ctx, 60*time.Second)
		versions, err := a.catalog.List(ctx, id, kernels.HostPlatform())
		if err != nil {
			u.Status = "unavailable"
		}
		installed, err2 := inventory.InstalledVersionsContext(ctx)
		cancel()
		if err2 == nil {
			for _, inst := range installed {
				if inst.Ref.Kernel == id && inst.Integrity == "verified" {
					u.Installed = append(u.Installed, inst.Tag)
				}
			}
		}
		if err == nil {
			for _, v := range versions {
				if v.Prerelease {
					if u.LatestPrerelease == "" || kernels.CompareTags(v.Tag, u.LatestPrerelease) > 0 {
						u.LatestPrerelease = v.Tag
					}
					continue
				}
				if u.LatestStable == "" || kernels.CompareTags(v.Tag, u.LatestStable) > 0 {
					u.LatestStable = v.Tag
				}
			}
			newestInstalled := ""
			for _, tag := range u.Installed {
				if newestInstalled == "" || kernels.CompareTags(tag, newestInstalled) > 0 {
					newestInstalled = tag
				}
			}
			if u.LatestStable != "" && newestInstalled != "" && kernels.CompareTags(u.LatestStable, newestInstalled) > 0 {
				u.UpdateAvailable = true
			}
		}
		out = append(out, u)
	}
	return out, nil
}
