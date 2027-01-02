package profiledb

import (
	"context"
	"errors"
	"os"
)

var (
	ErrPurgeNotArchived = errors.New("only archived profiles can be purged")
	ErrPurgeConfirm     = errors.New("profile name confirmation does not match")
)

// PurgeArchivedProfile permanently removes an archived profile: its record
// and its current browser data directory. The caller must have proved the
// profile is not running. The typed name must match exactly. Retired data
// directories from earlier version transitions are not touched.
func (s *Store) PurgeArchivedProfile(ctx context.Context, id string, expected Revision, confirmedName string) error {
	if ctx == nil {
		return ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return ErrNotFound
	}
	if p.Revision != expected {
		return ErrStale
	}
	if !p.Archived {
		return ErrPurgeNotArchived
	}
	if confirmedName != p.Name {
		return ErrPurgeConfirm
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	// Remove the record first so a crash after directory removal leaves no
	// record pointing at a missing directory; an orphaned directory is the
	// safe side of the failure.
	next := s.state.copy()
	delete(next.Profiles, id)
	if e := s.commit(next, nil); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return e
	}
	if e := s.data.RemoveAll(p.DataDirID); e != nil && !errors.Is(e, os.ErrNotExist) {
		return errors.Join(ErrPurgeDirectoryRemains, e)
	}
	return nil
}

// ErrPurgeDirectoryRemains marks a purged record whose directory could not
// be removed; the directory is then orphaned and holds no record.
var ErrPurgeDirectoryRemains = errors.New("profile record removed but its data directory remains")
