package main

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

var (
	errPreviewArchiveUnavailable = errors.New("preview profile archive operation unavailable; reconcile current data before retrying")
	archiveIDPattern             = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

func archiveBoundaryError(err error) error {
	return previewBoundaryError(err, errPreviewArchiveUnavailable,
		profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, profiledb.ErrProfileArchived, profiledb.ErrArchiveTransition,
		profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrInvalid, profiledb.ErrClosed, profiledb.ErrBusy,
		profiledb.ErrCorrupt, profiledb.ErrCapacity, profiledb.ErrCandidatePending,
		processes.ErrRecoveryRequired, processes.ErrLeaseChanged, processes.ErrBusy, processes.ErrClosed)
}

// ArchivePreviewProfile is an explicit local metadata transition. It neither
// deletes nor retires the browser directory, starts or stops a browser,
// creates a backup, changes the pin, nor schedules any later purge.
func (a *App) ArchivePreviewProfile(id string, expectedRevision uint64) (ProfileMutation, error) {
	return a.changePreviewProfileArchive(id, expectedRevision, true)
}

// RestoreArchivedPreviewProfile makes the same managed profile active again.
// It is NOT a backup restore, data copy, pin update, or browser launch.
func (a *App) RestoreArchivedPreviewProfile(id string, expectedRevision uint64) (ProfileMutation, error) {
	return a.changePreviewProfileArchive(id, expectedRevision, false)
}

func (a *App) changePreviewProfileArchive(id string, revision uint64, archived bool) (ProfileMutation, error) {
	if !archiveIDPattern.MatchString(id) || revision == 0 || revision > 1<<53-1 {
		return ProfileMutation{}, profiledb.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return ProfileMutation{}, archiveBoundaryError(e)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 15*time.Second)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = ctx.Err(); e != nil {
		return ProfileMutation{}, archiveBoundaryError(e)
	}
	p, e := s.GetProfile(id)
	if e != nil {
		return ProfileMutation{}, archiveBoundaryError(e)
	}
	if p.Revision != revision {
		return ProfileMutation{}, profiledb.ErrStale
	}
	if p.Archived == archived {
		return ProfileMutation{}, profiledb.ErrArchiveTransition
	}
	// A known unresolved in-memory supervisor owner is an additional veto,
	// even if its marker is unavailable. Lack of an observation never proves
	// the profile stopped: the DB still acquires the real nonblocking lease.
	a.processes.mu.Lock()
	manager := a.processes.manager
	a.processes.mu.Unlock()
	if manager != nil {
		for _, v := range manager.List() {
			if v.ProfileID != id {
				continue
			}
			if v.CleanupUnconfirmed {
				return ProfileMutation{}, processes.ErrRecoveryRequired
			}
			if v.State == processes.Running || v.State == processes.Stopping {
				return ProfileMutation{}, processes.ErrBusy
			}
		}
	}
	next, e := s.SetProfileArchived(ctx, id, revision, archived)
	return archiveResult(p, next, archived, e)
}

func archiveResult(p, next profiledb.Profile, archived bool, e error) (ProfileMutation, error) {
	if e != nil && (errors.Is(e, profiledb.ErrPublicationUnconfirmed) || !errors.Is(e, profiledb.ErrDurabilityUncertain)) {
		return ProfileMutation{}, archiveBoundaryError(e)
	}
	expected := p
	expected.Archived = archived
	expected.Revision++
	if next != expected {
		return ProfileMutation{}, profiledb.ErrPublicationUnconfirmed
	}
	return ProfileMutation{Profile: profileView(next), DurabilityUncertain: e != nil}, nil
}

// PurgeArchivedPreviewProfile permanently removes an archived profile and its
// browser data directory. The profile must be archived, must not be running,
// and the typed name must match the record exactly.
func (a *App) PurgeArchivedPreviewProfile(id string, expected uint64, confirmedName string) (ProfileMutation, error) {
	if a.profilesRunning(id) {
		return ProfileMutation{}, previewBoundaryError(processes.ErrBusy, errPreviewProfileMetadataUnavailable, processes.ErrBusy)
	}
	s, err := a.profileStore()
	if err != nil {
		return ProfileMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return ProfileMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	p, err := s.GetProfile(id)
	if err != nil {
		return ProfileMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 2*time.Minute)
	defer cancel()
	err = s.PurgeArchivedProfile(ctx, id, expected, confirmedName)
	if err != nil && !errors.Is(err, profiledb.ErrDurabilityUncertain) {
		return ProfileMutation{Profile: profileView(p)}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable,
			profiledb.ErrPurgeNotArchived, profiledb.ErrPurgeConfirm, profiledb.ErrPurgeDirectoryRemains, profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrInvalid)
	}
	return ProfileMutation{Profile: profileView(p), DurabilityUncertain: err != nil}, nil
}

// profilesRunning reports whether a browser process is currently observed
// for the profile.
func (a *App) profilesRunning(id string) bool {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	if m == nil {
		return false
	}
	for _, st := range m.List() {
		if st.ProfileID == id && st.State == processes.Running {
			return true
		}
	}
	return false
}
