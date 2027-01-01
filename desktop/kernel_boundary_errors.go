package main

import (
	"errors"
	"os"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

// Never pass lower-level diagnostic strings to the renderer, even for a
// recognized error. The raw error may include a private filesystem path or an
// HTTP transport URL. Only code-owned sentinels cross this boundary.
var (
	errKernelCatalogUnavailable = errors.New("official kernel release catalog unavailable")
	errKernelInventoryChanged   = errors.New("local kernel inventory changed; refresh installed versions")
	errKernelStoreUnavailable   = errors.New("local kernel inventory or storage unavailable")
	errKernelInstallUnavailable = errors.New("kernel installation could not be completed")
	errKernelGenerationMismatch = errors.New("installation returned a different or unverified generation")
)

func kernelCatalogBoundaryError(err error) error {
	return previewBoundaryError(err, errKernelCatalogUnavailable, kernels.ErrCatalogRateLimited, kernels.ErrCatalogReleaseChanged)
}

func kernelBoundaryError(err, fallback error) error {
	public := previewBoundaryError(err, fallback,
		kernels.ErrInstallPublicationUnconfirmed, kernels.ErrDurabilityUncertain,
		kernels.ErrReleaseIdentityConflict,
		kernels.ErrIntegrity,
		errKernelGenerationMismatch, kernels.ErrLaunchPathTooLong,
		os.ErrPermission, os.ErrNotExist)
	if public == kernels.ErrLaunchPathTooLong {
		return errPreviewLaunchPathTooLong
	}
	return public
}

func kernelStoreBoundaryError(err error) error {
	return kernelBoundaryError(err, errKernelStoreUnavailable)
}

func kernelInstallBoundaryError(err error) error {
	return kernelBoundaryError(err, errKernelInstallUnavailable)
}

// Integrity state is already computed by the store. A diagnostic can contain
// a private filename, directory, symlink target, or an arbitrary corrupt
// metadata value. Preserve each row and its honest state, never that text.
func kernelInventoryDiagnostic(v kernels.Installed) string {
	switch v.Integrity {
	case "corrupt":
		return "installed generation failed integrity verification"
	case "unverified":
		return "installed generation could not be verified"
	case "verified":
		return ""
	default:
		return "installed generation integrity status unavailable"
	}
}
