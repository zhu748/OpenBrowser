package main

import (
	"context"
	"errors"

	"github.com/zhu748/OpenBrowser/desktop/internal/accounts"
	"github.com/zhu748/OpenBrowser/desktop/internal/extensions"
	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	"github.com/zhu748/OpenBrowser/desktop/internal/templates"
)

var (
	errPreviewExtensionUnavailable = errors.New("local extension inventory operation unavailable")
	errPreviewMigrationUnavailable = errors.New("local migration review unavailable")
)

// previewBoundaryError reconstructs an error solely from a code-owned
// sentinel. Even a recognized error may have been wrapped/joined with a
// filesystem path, selected file, or payload; never return the original.
func previewBoundaryError(err, fallback error, known ...error) error {
	if err == nil {
		return nil
	}
	for _, sentinel := range known {
		if errors.Is(err, sentinel) {
			return sentinel
		}
	}
	switch {
	case errors.Is(err, context.Canceled):
		return context.Canceled
	case errors.Is(err, context.DeadlineExceeded):
		return context.DeadlineExceeded
	default:
		return fallback
	}
}
func extensionBoundaryError(err error) error {
	return previewBoundaryError(err, errPreviewExtensionUnavailable,
		extensions.ErrUnsupportedFormat, extensions.ErrUnsafePackage, extensions.ErrPackageLimit,
		extensions.ErrInvalidManifest, extensions.ErrInvalidCandidate, extensions.ErrStoreCorrupt,
		extensions.ErrClosed, extensions.ErrCommitDurability)
}
func migrationBoundaryError(err error) error {
	return previewBoundaryError(err, errPreviewMigrationUnavailable,
		legacymigration.ErrSnapshotRequired, legacymigration.ErrPlanCapacity, legacymigration.ErrOfflineRequired,
		legacymigration.ErrSourceLayout, legacymigration.ErrSourceChanged, legacymigration.ErrDestination,
		legacymigration.ErrDestinationExists, legacymigration.ErrBackup, legacymigration.ErrIntegrity,
		legacymigration.ErrSchema, legacymigration.ErrDurability)
}
func accountBoundaryError(err error) error {
	return previewBoundaryError(err, accounts.ErrIO, accounts.ErrInvalid, accounts.ErrStale, accounts.ErrNotFound,
		accounts.ErrClosed, accounts.ErrLocked, accounts.ErrCorrupt, accounts.ErrIO, accounts.ErrCapacity, accounts.ErrDurabilityUncertain)
}
func templateBoundaryError(err error) error {
	return previewBoundaryError(err, templates.ErrIO, templates.ErrInvalid, templates.ErrUnsupportedPreference,
		templates.ErrFamilyChange, templates.ErrStale, templates.ErrNotFound, templates.ErrCapacity,
		templates.ErrLocked, templates.ErrCorrupt, templates.ErrIO, templates.ErrDurability, templates.ErrPublicationUnconfirmed, templates.ErrClosed, errTemplateGeneration)
}
