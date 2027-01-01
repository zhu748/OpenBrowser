package main

import (
	"context"
	"errors"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// KernelReferenceReport intentionally contains only an exact installed
// identity and bounded aggregate metadata. Counts are absent on every error.
type KernelReferenceReport struct {
	Status string                      `json:"status"`
	Kernel string                      `json:"kernel,omitempty"`
	Tag    string                      `json:"tag,omitempty"`
	SHA256 string                      `json:"sha256,omitempty"`
	Counts *profiledb.KernelReferences `json:"counts,omitempty"`
}

// GetPreviewKernelReferences is an explicit local read, not a safety check for
// deleting a kernel. Neither service is lazily opened here, since Open may
// initialize or recover state. Only already-open, trusted preview stores are
// consulted. A profile mutation may begin immediately after an observation.
func (a *App) GetPreviewKernelReferences(kernel, tag, digest string) KernelReferenceReport {
	fail := func(status string) KernelReferenceReport { return KernelReferenceReport{Status: status} }
	id := kernels.KernelID(kernel)
	if !capabilityTagValid(id, tag) || !previewCapabilityDigest.MatchString(digest) {
		return fail("invalid")
	}
	if !capabilityPlatformSupported(kernels.HostPlatform()) || a.ctx.Err() != nil {
		return fail("unavailable")
	}
	ref := kernels.InstallRef{Kernel: id, SHA256: digest}
	family := profiledb.Chromium
	if id == kernels.Camoucat {
		family = profiledb.Firefox
	}
	pin := profiledb.KernelPin{Family: family, Version: tag, KernelDigest: digest}
	p := a.profiles
	p.mu.Lock()
	store := p.store
	p.mu.Unlock()
	if store == nil {
		return fail("unavailable")
	}
	// Observe task epoch before the expensive selected-generation verification.
	t := a.tasks
	t.mu.Lock()
	generation, cacheGeneration := t.generation, t.cacheGeneration
	observedStore := t.store
	t.mu.Unlock()
	verifier, e := a.capabilitiesVerifier(ref)
	if errors.Is(e, errPreviewCapabilitiesInstalling) {
		return fail("busy")
	}
	if e != nil {
		return fail("unavailable")
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	installed, e := verifier.Verify(ctx, ref)
	if e != nil || ctx.Err() != nil {
		return fail("unavailable")
	}
	if installed.Ref != ref || installed.Tag != tag || installed.Platform != kernels.HostPlatform() ||
		installed.Integrity != "verified" || !previewCapabilityDigest.MatchString(installed.TreeSHA256) {
		return fail("unavailable")
	}
	// Avoid waiting behind an explicit profile operation, and take exactly one
	// bounded proof of active and archived profile metadata. No locks span Verify.
	if !p.operations.TryLock() {
		return fail("busy")
	}
	defer p.operations.Unlock()
	counts, e := store.CountKernelReferences(ctx, pin)
	if errors.Is(e, profiledb.ErrBusy) {
		return fail("busy")
	}
	if errors.Is(e, profiledb.ErrCorrupt) || errors.Is(e, profiledb.ErrPublicationUnconfirmed) {
		return fail("changed")
	}
	if e != nil || ctx.Err() != nil {
		return fail("unavailable")
	}
	p.mu.Lock()
	sameStore := p.store == store
	p.mu.Unlock()
	if !sameStore {
		return fail("changed")
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.store != observedStore || t.generation != generation || t.cacheGeneration != cacheGeneration {
		return fail("changed")
	}
	if _, blocked := t.blocked[ref]; blocked {
		return fail("changed")
	}
	for _, j := range t.jobs {
		if j.ref == ref && (j.status.State == "downloading" || j.status.State == "installing" || j.status.State == "cancelling") {
			return fail("busy")
		}
	}
	if ctx.Err() != nil {
		return fail("unavailable")
	}
	return KernelReferenceReport{Status: "ready", Kernel: kernel, Tag: tag, SHA256: digest, Counts: &counts}
}
