package main

import (
	"errors"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

var errPreviewRemarkUnavailable = errors.New("local remark update unavailable; read current profile metadata before retrying")

func remarkBoundaryError(e error) error {
	return previewBoundaryError(e, errPreviewRemarkUnavailable,
		profiledb.ErrProfileArchived, profiledb.ErrInvalid, profiledb.ErrNotFound, profiledb.ErrStale, profiledb.ErrClosed, profiledb.ErrBusy,
		profiledb.ErrCorrupt, profiledb.ErrCapacity, profiledb.ErrDurabilityUncertain, profiledb.ErrPublicationUnconfirmed)
}

// SetPreviewProfileRemark is an explicit edit to one non-sensitive display
// note. It has no browser settings, credential, data payload, process,
// kernel, export or network capability.
func (a *App) SetPreviewProfileRemark(id string, expectedRevision uint64, remark string) (ProfileMutation, error) {
	if expectedRevision == 0 || expectedRevision > 1<<53-1 {
		return ProfileMutation{}, profiledb.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return ProfileMutation{}, remarkBoundaryError(e)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = a.ctx.Err(); e != nil {
		return ProfileMutation{}, remarkBoundaryError(e)
	}
	r, e := profileResult(s.SetProfileRemark(id, expectedRevision, remark))
	if e != nil {
		return ProfileMutation{}, remarkBoundaryError(e)
	}
	return r, nil
}
