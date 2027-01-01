package main

import (
	"context"
	"errors"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/profileversions"
)

// Only non-sensitive receipts are returned to the renderer. Neither stored
// browser payloads nor private directory identities/paths leave these methods.
type PreviewBackup struct {
	ID           string `json:"id"`
	ProfileID    string `json:"profileId"`
	Family       string `json:"family"`
	Version      string `json:"version"`
	KernelDigest string `json:"kernelDigest"`
	Revision     uint64 `json:"revision"`
	Bytes        int64  `json:"bytes"`
	CreatedAt    string `json:"createdAt"`
}
type PreviewBackupList struct {
	Backups      []PreviewBackup `json:"backups"`
	Unrecognized int             `json:"unrecognized"`
}
type PreviewRollbackStage struct {
	ID                  string        `json:"id"`
	Backup              PreviewBackup `json:"backup"`
	TargetRevision      uint64        `json:"targetRevision"`
	DurabilityUncertain bool          `json:"durabilityUncertain"`
}
type PreviewVersionReceipt struct {
	State  string        `json:"state"`
	Before ProfileView   `json:"before"`
	After  ProfileView   `json:"after"`
	Backup PreviewBackup `json:"backup"`
}

func backupView(m profilebackup.Manifest) PreviewBackup {
	return PreviewBackup{m.ID, m.ProfileID, string(m.Family), m.Version, m.KernelDigest, m.Revision, m.Bytes, m.CreatedAt.UTC().Format(time.RFC3339Nano)}
}
func viewReceipt(r profileversions.Receipt, e error) (PreviewVersionReceipt, error) {
	if e != nil && r.State != "published_unconfirmed" && r.State != "published" {
		return PreviewVersionReceipt{}, previewVersionBoundaryError(e)
	}
	return PreviewVersionReceipt{r.State, profileView(r.Before), profileView(r.After), backupView(r.Backup)}, nil
}
func viewStageReceipt(r profilebackup.StagedRestore, err error) (PreviewRollbackStage, error) {
	// An uncertainty receipt is meaningful only for an actually published
	// stage. A failed pre-stage operation must remain a failed operation.
	if err != nil && (!errors.Is(err, profilebackup.ErrDurabilityUncertain) || r.ID == "") {
		return PreviewRollbackStage{}, previewVersionBoundaryError(err)
	}
	return PreviewRollbackStage{r.ID, backupView(r.Backup), r.TargetRevision, err != nil}, nil
}

func (a *App) versionServices() (*profiledb.Store, *profilebackup.Store, *profileversions.Service, error) {
	s, err := a.profileStore()
	if err != nil {
		return nil, nil, nil, err
	}
	installs, err := a.installStore()
	if err != nil {
		return nil, nil, nil, err
	}
	verifier, ok := installs.(profileversions.Verifier)
	if !ok {
		return nil, nil, nil, errors.New("verified kernel service unavailable")
	}
	backups, err := profilebackup.New(s)
	if err != nil {
		return nil, nil, nil, err
	}
	v, err := profileversions.New(s, backups, verifier)
	return s, backups, v, err
}
func (a *App) ListPreviewBackups(profileID string) (PreviewBackupList, error) {
	if !previewBackupIDPattern.MatchString(profileID) {
		return PreviewBackupList{}, profilebackup.ErrInvalid
	}
	s, err := a.profileStore()
	if err != nil {
		return PreviewBackupList{}, previewBackupBoundaryError(err)
	}
	p, err := s.GetProfile(profileID)
	if err != nil {
		return PreviewBackupList{}, previewBackupBoundaryError(err)
	}
	// History must remain available for manual backup reconciliation even
	// when the kernel inventory is missing or not currently verifiable.
	backups, err := profilebackup.New(s)
	if err != nil {
		return PreviewBackupList{}, previewBackupBoundaryError(err)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 2*time.Minute)
	defer cancel()
	rows, err := backups.Inventory(ctx)
	if err != nil {
		return PreviewBackupList{}, previewBackupBoundaryError(err)
	}
	out := PreviewBackupList{Backups: []PreviewBackup{}}
	for _, row := range rows {
		if row.Manifest == nil {
			out.Unrecognized++
			continue
		}
		m := *row.Manifest
		if m.ProfileID != p.ID {
			continue
		}
		if m.ID != row.ID || m.Family != p.Family || m.Revision > p.Revision || (m.Revision == p.Revision &&
			(m.DataDirID != p.DataDirID || m.Version != p.Version || m.KernelDigest != p.KernelDigest)) {
			out.Unrecognized++
			continue
		}
		out.Backups = append(out.Backups, backupView(m))
	}
	current, err := s.GetProfile(profileID)
	if err != nil {
		return PreviewBackupList{}, previewBackupBoundaryError(err)
	}
	if current != p {
		return PreviewBackupList{}, profiledb.ErrStale
	}
	return out, nil
}
func versionRef(kernel, digest string) kernels.InstallRef {
	return kernels.InstallRef{Kernel: kernels.KernelID(kernel), SHA256: digest}
}

// Called under profiles.operations. Resolve the exact active revision before
// creating any backup or kernel services for a version-changing action.
func (a *App) versionServiceForProfile(ctx context.Context, id string, revision uint64) (*profileversions.Service, error) {
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	s, e := a.profileStore()
	if e != nil {
		return nil, e
	}
	p, e := s.GetProfile(id)
	if e != nil {
		return nil, e
	}
	if p.Revision != revision {
		return nil, profiledb.ErrStale
	}
	if p.Archived {
		return nil, profiledb.ErrProfileArchived
	}
	_, _, service, e := a.versionServices()
	return service, e
}
func (a *App) UpdatePreviewProfileKernel(id string, revision uint64, kernel, digest string, acceptPrerelease bool) (PreviewVersionReceipt, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Minute)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	service, err := a.versionServiceForProfile(ctx, id, revision)
	if err != nil {
		return PreviewVersionReceipt{}, previewVersionBoundaryError(err)
	}
	r, err := service.Update(ctx, id, revision, versionRef(kernel, digest), acceptPrerelease)
	return viewReceipt(r, err)
}
func (a *App) StagePreviewProfileRollback(id string, revision uint64, backupID, kernel, digest string, acceptPrerelease bool) (PreviewRollbackStage, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Minute)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	service, err := a.versionServiceForProfile(ctx, id, revision)
	if err != nil {
		return PreviewRollbackStage{}, previewVersionBoundaryError(err)
	}
	r, err := service.StageRollback(ctx, id, revision, backupID, versionRef(kernel, digest), acceptPrerelease)
	return viewStageReceipt(r, err)
}
func (a *App) ApplyPreviewProfileRollback(id string, revision uint64, backupID, stageID, kernel, digest string, acceptPrerelease bool) (PreviewVersionReceipt, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Minute)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	service, err := a.versionServiceForProfile(ctx, id, revision)
	if err != nil {
		return PreviewVersionReceipt{}, previewVersionBoundaryError(err)
	}
	r, err := service.ApplyRollback(ctx, id, revision, backupID, stageID, versionRef(kernel, digest), acceptPrerelease)
	return viewReceipt(r, err)
}
