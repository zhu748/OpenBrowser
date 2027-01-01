package main

import (
	"errors"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

var errPreviewFavoriteUnavailable = errors.New("local favorite update unavailable; read current profile metadata before retrying")

func favoriteBoundaryError(e error) error {
	return previewBoundaryError(e, errPreviewFavoriteUnavailable,
		profiledb.ErrProfileArchived, profiledb.ErrInvalid, profiledb.ErrNotFound, profiledb.ErrStale, profiledb.ErrClosed, profiledb.ErrBusy,
		profiledb.ErrCorrupt, profiledb.ErrCapacity, profiledb.ErrDurabilityUncertain, profiledb.ErrPublicationUnconfirmed)
}

// SetPreviewProfileFavorite is one explicit local display marker edit. It
// cannot affect actual browser behavior, clone/archive/delete a profile,
// choose a generation, start a process, or access any browser payload.
func (a *App) SetPreviewProfileFavorite(id string, expectedRevision uint64, favorite bool) (ProfileMutation, error) {
	if expectedRevision == 0 || expectedRevision > 1<<53-1 {
		return ProfileMutation{}, profiledb.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return ProfileMutation{}, favoriteBoundaryError(e)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = a.ctx.Err(); e != nil {
		return ProfileMutation{}, favoriteBoundaryError(e)
	}
	r, e := profileResult(s.SetProfileFavorite(id, expectedRevision, favorite))
	if e != nil {
		return ProfileMutation{}, favoriteBoundaryError(e)
	}
	return r, nil
}
