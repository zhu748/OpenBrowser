package main

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// PreviewBackupReceipt contains only the existing safe metadata projection.
// A durability warning means the exact copy was visible, not that disk flush
// was confirmed. Unknown publication deliberately has no receipt.
type PreviewBackupReceipt struct {
	Backup              PreviewBackup `json:"backup"`
	DurabilityUncertain bool          `json:"durabilityUncertain"`
}

var (
	errPreviewBackupUnavailable = errors.New("preview backup operation unavailable; reconcile the backup history before retrying")
	previewBackupIDPattern      = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

func previewBackupBoundaryError(e error) error {
	public := previewVersionBoundaryError(e)
	if public == errPreviewVersionUnavailable {
		return errPreviewBackupUnavailable
	}
	return public
}

func previewBackupResult(p profiledb.Profile, m profilebackup.Manifest, e error) (PreviewBackupReceipt, error) {
	if e != nil && (errors.Is(e, profilebackup.ErrPublicationUnconfirmed) || !errors.Is(e, profilebackup.ErrDurabilityUncertain)) {
		return PreviewBackupReceipt{}, previewBackupBoundaryError(e)
	}
	// Defensive projection: the receipt must match the exact profile revision
	// admitted by this explicit action, including backend-only generation ID.
	if !previewBackupIDPattern.MatchString(m.ID) || m.ProfileID != p.ID || m.DataDirID != p.DataDirID ||
		m.Revision != p.Revision || m.Family != p.Family || m.Version != p.Version || m.KernelDigest != p.KernelDigest ||
		m.Bytes < 0 || m.CreatedAt.IsZero() {
		return PreviewBackupReceipt{}, profilebackup.ErrPublicationUnconfirmed
	}
	return PreviewBackupReceipt{Backup: backupView(m), DurabilityUncertain: e != nil}, nil
}

// CreatePreviewProfileBackup is a manual stopped-profile snapshot. It never
// launches a browser or requires another kernel download. No renderer path,
// browser bytes, secret, restore instruction or arbitrary file name enters or
// leaves this binding. A missing/corrupt installed kernel does not prevent
// backing up an otherwise valid local profile.
func (a *App) CreatePreviewProfileBackup(profileID string, expectedRevision uint64) (PreviewBackupReceipt, error) {
	if !previewBackupIDPattern.MatchString(profileID) || expectedRevision == 0 || expectedRevision > 1<<53-1 {
		return PreviewBackupReceipt{}, profilebackup.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return PreviewBackupReceipt{}, previewBackupBoundaryError(e)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Minute)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = ctx.Err(); e != nil {
		return PreviewBackupReceipt{}, previewBackupBoundaryError(e)
	}
	p, e := s.GetProfile(profileID)
	if e != nil {
		return PreviewBackupReceipt{}, previewBackupBoundaryError(e)
	}
	if p.Revision != expectedRevision {
		return PreviewBackupReceipt{}, profiledb.ErrStale
	}
	if p.Archived {
		return PreviewBackupReceipt{}, profiledb.ErrProfileArchived
	}
	backups, e := profilebackup.New(s)
	if e != nil {
		return PreviewBackupReceipt{}, previewBackupBoundaryError(e)
	}
	m, e := backups.Create(ctx, p.ID, p.Revision)
	return previewBackupResult(p, m, e)
}

// VerifyPreviewProfileBackup verifies only the selected existing private copy
// associated with the current profile. A valid result is not a statement
// about the current browser data, a running browser, or restore eligibility.
func (a *App) VerifyPreviewProfileBackup(profileID, backupID string) (PreviewBackup, error) {
	if !previewBackupIDPattern.MatchString(profileID) || !previewBackupIDPattern.MatchString(backupID) {
		return PreviewBackup{}, profilebackup.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return PreviewBackup{}, previewBackupBoundaryError(e)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Minute)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = ctx.Err(); e != nil {
		return PreviewBackup{}, previewBackupBoundaryError(e)
	}
	if _, e = s.GetProfile(profileID); e != nil {
		return PreviewBackup{}, previewBackupBoundaryError(e)
	}
	backups, e := profilebackup.New(s)
	if e != nil {
		return PreviewBackup{}, previewBackupBoundaryError(e)
	}
	m, e := backups.VerifyForProfile(ctx, profileID, backupID)
	if e != nil {
		return PreviewBackup{}, previewBackupBoundaryError(e)
	}
	if m.ProfileID != profileID || m.ID != backupID {
		return PreviewBackup{}, profilebackup.ErrIntegrity
	}
	return backupView(m), nil
}
