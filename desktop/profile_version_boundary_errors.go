package main

import (
	"errors"
	"os"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/profileversions"
)

var errPreviewVersionUnavailable = errors.New("preview version operation unavailable; reconcile the current profile and backup history before retrying")

// Project both raw and wrapped errors to path-free, code-owned sentinels.
// A published receipt or staged-copy durability warning is handled separately
// by the corresponding binding, rather than flattened into a generic failure.
func previewVersionBoundaryError(err error) error {
	public := previewBoundaryError(err, errPreviewVersionUnavailable,
		profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, profilebackup.ErrPublicationUnconfirmed, profilebackup.ErrDurabilityUncertain, kernels.ErrInstallPublicationUnconfirmed, kernels.ErrDurabilityUncertain,
		profiledb.ErrProfileArchived, profiledb.ErrArchiveTransition, profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrInvalid, profiledb.ErrClosed, profiledb.ErrBusy,
		profiledb.ErrGroupInUse, profiledb.ErrFamilyChange, profiledb.ErrGenerationRequired, profiledb.ErrGenerationUnchanged,
		profiledb.ErrCandidatePending, profiledb.ErrCandidateInvalid, profiledb.ErrCandidateValidation, profiledb.ErrCorrupt, profiledb.ErrCapacity,
		profileversions.ErrDirection, profileversions.ErrPrerelease, profileversions.ErrInvalid,
		profilebackup.ErrInvalid, profilebackup.ErrUnsafe, profilebackup.ErrChanged, profilebackup.ErrCapacity, profilebackup.ErrIntegrity,
		processes.ErrLeaseChanged, processes.ErrBusy, processes.ErrRecoveryRequired, processes.ErrClosed,
		kernels.ErrIntegrity, kernels.ErrReleaseIdentityConflict, kernels.ErrLaunchPathTooLong, os.ErrPermission, os.ErrNotExist)
	if public == kernels.ErrLaunchPathTooLong {
		return errPreviewLaunchPathTooLong
	}
	return public
}
