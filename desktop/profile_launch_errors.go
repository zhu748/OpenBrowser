package main

import (
	"errors"
	"os"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// The renderer receives a fixed public code, not the kernel diagnostics,
// underlying absolute paths, or a fabricated ProcessStatus. This is a
// definitive refusal before process admission.
var (
	errPreviewLaunchPathTooLong   = errors.New("preview_launch_path_too_long")
	errPreviewLaunchUnavailable   = errors.New("browser start could not be confirmed; check process and recovery status")
	errPreviewStopUnavailable     = errors.New("browser stop could not be confirmed; check process and recovery status")
	errPreviewRecoveryUnavailable = errors.New("preview recovery status unavailable")
)

func publicPreviewProcessError(err, fallback error) error {
	return previewBoundaryError(err, fallback,
		processes.ErrRecoveryRequired, processes.ErrLeaseChanged, processes.ErrBusy, processes.ErrClosed, processes.ErrUnknown, processes.ErrElevatedBrowserHost, processes.ErrHostResources,
		processes.ErrNoDevTools, processes.ErrDevToolsTarget, processes.ErrBiDiSessionLost,
		profiledb.ErrProfileArchived, profiledb.ErrArchiveTransition, profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrInvalid, profiledb.ErrClosed, profiledb.ErrBusy,
		profiledb.ErrCorrupt, profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, profiledb.ErrCapacity,
		kernels.ErrIntegrity, kernels.ErrReleaseIdentityConflict, kernels.ErrInstallPublicationUnconfirmed, kernels.ErrDurabilityUncertain,
		os.ErrPermission, os.ErrNotExist)
}

// Only executable preflight is permitted to claim the exact path-budget
// refusal. A transport error or an unrelated/post-admission diagnostic
// mentioning that code remains an ordinary unconfirmed start outcome.
func publicPreviewLaunchError(err error) error {
	if errors.Is(err, kernels.ErrLaunchPathTooLong) {
		return errPreviewLaunchPathTooLong
	}
	return publicPreviewProcessError(err, errPreviewLaunchUnavailable)
}

func publicProcessDetail(s processes.Status) string {
	if s.CleanupUnconfirmed {
		return processes.ErrRecoveryRequired.Error()
	}
	if s.Detail == "" {
		return ""
	}
	if s.State == processes.Failed {
		return "browser process operation failed"
	}
	return "browser process reported a diagnostic"
}
