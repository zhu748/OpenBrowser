package main

import (
	"context"
	"errors"
	"os"
	"regexp"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/browserconfig"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

var (
	errPreviewCapabilitiesInvalid     = errors.New("invalid kernel capability selection")
	errPreviewCapabilitiesUnavailable = errors.New("local kernel capabilities unavailable; refresh installed kernels before retrying")
	errPreviewCapabilitiesUnsupported = errors.New("local kernel capability verification is unsupported")
	errPreviewCapabilitiesUnverified  = errors.New("selected installed kernel generation could not be verified")
	errPreviewCapabilitiesInstalling  = errors.New("selected kernel installation has not finished")
	previewCapabilityDigest           = regexp.MustCompile(`^[0-9a-f]{64}$`)
	previewCapabilityChromiumTag      = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$`)
	previewCapabilityGeckoTag         = regexp.MustCompile(`^v[0-9]+(?:\.[0-9]+){1,3}(?:-(?:alpha|beta|rc)\.[0-9]+)?$`)
)

func previewCapabilitiesBoundaryError(err error) error {
	return previewBoundaryError(err, errPreviewCapabilitiesUnavailable,
		kernels.ErrInstallPublicationUnconfirmed, kernels.ErrDurabilityUncertain,
		kernels.ErrIntegrity, kernels.ErrReleaseIdentityConflict,
		browserconfig.ErrInvalid, browserconfig.ErrUnsupported,
		errPreviewCapabilitiesInvalid, errPreviewCapabilitiesUnavailable,
		errPreviewCapabilitiesUnsupported, errPreviewCapabilitiesUnverified,
		errPreviewCapabilitiesInstalling, os.ErrNotExist, os.ErrPermission)
}

func capabilityTagValid(kernel kernels.KernelID, tag string) bool {
	// The production installer verifies these release-tag grammars as part
	// of Verify. Check them again before projecting any verifier result to
	// the renderer, in addition to the registry's bounded Target.Valid.
	if len(tag) == 0 || len(tag) > 64 {
		return false
	}
	switch kernel {
	case kernels.FingerprintChromium:
		return previewCapabilityChromiumTag.MatchString(tag)
	case kernels.Camoucat:
		return previewCapabilityGeckoTag.MatchString(tag)
	}
	return false
}

func capabilityPlatformSupported(p kernels.Platform) bool {
	return (p.OS == "linux" || p.OS == "windows" || p.OS == "darwin") &&
		(p.Arch == "amd64" || p.Arch == "arm64" || p.Arch == "386")
}

// capabilitiesVerifier observes existing local inventory only. Opening a new
// kernel cache/store would create directories and initialize an HTTP client;
// this report must not do either. A selected installed row is obtained from
// the ordinary inventory; if that service is unavailable, ask for a refresh.
// No task lock is held while expensive verification reads the selected tree.
func (a *App) capabilitiesVerifier(ref kernels.InstallRef) (verifiedInstallStore, error) {
	t := a.tasks
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, blocked := t.blocked[ref]; blocked {
		return nil, kernels.ErrInstallPublicationUnconfirmed
	}
	for _, j := range t.jobs {
		if j.ref != ref {
			continue
		}
		switch j.status.State {
		case "downloading", "installing", "cancelling":
			return nil, errPreviewCapabilitiesInstalling
		}
	}
	if t.store == nil {
		return nil, errPreviewCapabilitiesUnavailable
	}
	verifier, ok := t.store.(verifiedInstallStore)
	if !ok {
		return nil, errPreviewCapabilitiesUnsupported
	}
	return verifier, nil
}

// GetPreviewKernelCapabilities verifies an explicitly selected installed
// local artifact, then reports only exact-artifact review evidence (static and
// bounded historical native observations).
// It neither downloads nor opens a browser, applies any preference, changes
// platform/identity settings, or exposes the installed filesystem path.
// The report is a point-in-time observation, never a launch certification.
func (a *App) GetPreviewKernelCapabilities(kernel, digest string) (browserconfig.Capabilities, error) {
	id := kernels.KernelID(kernel)
	if id != kernels.FingerprintChromium && id != kernels.Camoucat ||
		len(digest) != 64 || !previewCapabilityDigest.MatchString(digest) {
		return browserconfig.Capabilities{}, errPreviewCapabilitiesInvalid
	}
	platform := kernels.HostPlatform()
	if !capabilityPlatformSupported(platform) {
		return browserconfig.Capabilities{}, errPreviewCapabilitiesUnsupported
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	if e := ctx.Err(); e != nil {
		return browserconfig.Capabilities{}, previewCapabilitiesBoundaryError(e)
	}
	ref := kernels.InstallRef{Kernel: id, SHA256: digest}
	verifier, e := a.capabilitiesVerifier(ref)
	if e != nil {
		return browserconfig.Capabilities{}, previewCapabilitiesBoundaryError(e)
	}
	installed, e := verifier.Verify(ctx, ref)
	if ctx.Err() != nil {
		return browserconfig.Capabilities{}, previewCapabilitiesBoundaryError(ctx.Err())
	}
	if e != nil {
		return browserconfig.Capabilities{}, previewCapabilitiesBoundaryError(e)
	}
	target := browserconfig.FromInstalled(installed)
	if installed.Ref != ref || installed.Platform != platform || installed.Integrity != "verified" ||
		!capabilityTagValid(id, installed.Tag) || len(installed.TreeSHA256) != 64 || !target.Valid() {
		return browserconfig.Capabilities{}, errPreviewCapabilitiesUnverified
	}
	report := browserconfig.Lookup(target)
	// The current preview exposes evidence only. Even a future registry change
	// must not silently claim mutable/launch support from this read-only slice.
	if report.Target != target || report.ManagedProfileDirectory.Supported ||
		report.UILanguage.Supported || report.UITheme.Supported {
		return browserconfig.Capabilities{}, errPreviewCapabilitiesUnsupported
	}
	// Verify may have overlapped an install for this exact generation. An
	// active or unconfirmed publication must not yield a capability report.
	if _, e := a.capabilitiesVerifier(ref); e != nil {
		return browserconfig.Capabilities{}, previewCapabilitiesBoundaryError(e)
	}
	if e := ctx.Err(); e != nil {
		return browserconfig.Capabilities{}, previewCapabilitiesBoundaryError(e)
	}
	return report, nil
}
