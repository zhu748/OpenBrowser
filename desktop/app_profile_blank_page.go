package main

import (
	"errors"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

var errPreviewBlankPageUnavailable = errors.New("local startup page preference unavailable; read current profile metadata before retrying")

func blankPageBoundaryError(e error) error {
	return previewBoundaryError(e, errPreviewBlankPageUnavailable,
		profiledb.ErrProfileArchived, profiledb.ErrInvalid, profiledb.ErrNotFound, profiledb.ErrStale, profiledb.ErrClosed, profiledb.ErrBusy,
		profiledb.ErrCorrupt, profiledb.ErrCapacity, profiledb.ErrDurabilityUncertain, profiledb.ErrPublicationUnconfirmed)
}

// SetPreviewProfileOpenBlankPage changes the local, per-profile startup
// request for the next launch. It does not navigate a currently running
// browser or modify native browser preferences. False means unchanged native
// startup; true requests about:blank. No arbitrary URL crosses this binding.
func (a *App) SetPreviewProfileOpenBlankPage(id string, expectedRevision uint64, openBlankPage bool) (ProfileMutation, error) {
	if expectedRevision == 0 || expectedRevision > 1<<53-1 {
		return ProfileMutation{}, profiledb.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return ProfileMutation{}, blankPageBoundaryError(e)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = a.ctx.Err(); e != nil {
		return ProfileMutation{}, blankPageBoundaryError(e)
	}
	r, e := profileResult(s.SetProfileOpenBlankPage(id, expectedRevision, openBlankPage))
	if e != nil {
		return ProfileMutation{}, blankPageBoundaryError(e)
	}
	return r, nil
}
