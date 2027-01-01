package main

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// EmptyGroupDeletion confirms only removal of one empty group record. It does
// not imply removal of a profile, browser data, backup, or filesystem path.
type EmptyGroupDeletion struct {
	ID                  string `json:"id"`
	Deleted             bool   `json:"deleted"`
	DurabilityUncertain bool   `json:"durabilityUncertain"`
}

var (
	errPreviewEmptyGroupDeleteUnavailable = errors.New("empty project deletion unavailable; reconcile current project metadata before retrying")
	emptyGroupIDPattern                   = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

func emptyGroupDeleteBoundaryError(err error) error {
	return previewBoundaryError(err, errPreviewEmptyGroupDeleteUnavailable,
		profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain,
		profiledb.ErrStale, profiledb.ErrGroupInUse, profiledb.ErrInvalid, profiledb.ErrNotFound,
		profiledb.ErrClosed, profiledb.ErrBusy, profiledb.ErrCorrupt, profiledb.ErrCapacity)
}

// DeleteEmptyPreviewGroup is an explicit, revision-checked deletion of empty
// project metadata only. The database rechecks all active AND archived profile
// references atomically. No filesystem paths, browser actions, cascade or
// reassignment are accepted from the renderer.
func (a *App) DeleteEmptyPreviewGroup(id string, expectedRevision uint64) (EmptyGroupDeletion, error) {
	if !emptyGroupIDPattern.MatchString(id) || expectedRevision == 0 || expectedRevision > 1<<53-1 {
		return EmptyGroupDeletion{}, profiledb.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return EmptyGroupDeletion{}, emptyGroupDeleteBoundaryError(e)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 15*time.Second)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = ctx.Err(); e != nil {
		return EmptyGroupDeletion{}, emptyGroupDeleteBoundaryError(e)
	}
	return emptyGroupDeletionResult(id, s.DeleteGroupContext(ctx, id, expectedRevision))
}

func emptyGroupDeletionResult(id string, e error) (EmptyGroupDeletion, error) {
	if e != nil && (errors.Is(e, profiledb.ErrPublicationUnconfirmed) || !errors.Is(e, profiledb.ErrDurabilityUncertain)) {
		return EmptyGroupDeletion{}, emptyGroupDeleteBoundaryError(e)
	}
	if !emptyGroupIDPattern.MatchString(id) {
		return EmptyGroupDeletion{}, profiledb.ErrPublicationUnconfirmed
	}
	// A true ordinary result or durability-uncertain result is returned only
	// after the store's exact same visible-state publication proof.
	return EmptyGroupDeletion{ID: id, Deleted: true, DurabilityUncertain: e != nil}, nil
}
