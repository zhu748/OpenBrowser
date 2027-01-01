package profiledb

import (
	"context"
	"errors"
	"os"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// SetProfileArchived changes only reversible archival metadata and the exact
// record revision. Neither action retires, deletes, copies, moves, or opens
// browser payloads. Restore means making this *same* directory/pin active,
// not restoring a backup or starting any browser. The real stopped-data
// lease is acquired here from the verified current managed directory; no
// caller-supplied filesystem path, fake lock or active-process guess is accepted.
func (s *Store) SetProfileArchived(ctx context.Context, id string, expected Revision, archived bool) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx == nil {
		return Profile{}, ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return Profile{}, e
	}
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if p.Revision != expected {
		return Profile{}, ErrStale
	}
	if p.Archived == archived {
		return Profile{}, ErrArchiveTransition
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	if s.generations[id] != nil {
		return Profile{}, ErrCandidatePending
	}
	dir, e := s.prepareDataDir(id, expected, true)
	if e != nil {
		return Profile{}, e
	}
	if e = ctx.Err(); e != nil {
		return Profile{}, e
	}
	// The platform lease acquisition is exclusive, nonblocking, and checks
	// the persistent recovery marker after lock acquisition. Never auto-stop.
	lease, e := processes.AcquireStoppedDataLease(s.DataRoot(), dir)
	if e != nil {
		return Profile{}, e
	}
	defer lease.Close()
	validate := func() error {
		if e := lease.Validate(); e != nil {
			return e
		}
		actual, e := s.checkActive(p.DataDirID)
		if e != nil {
			return e
		}
		held, e := lease.Root().Stat(".")
		if e != nil || !safeDir(held) || !os.SameFile(actual, held) {
			return ErrCorrupt
		}
		return lease.Validate()
	}
	if e = validate(); e != nil {
		return Profile{}, e
	}
	if e = ctx.Err(); e != nil {
		return Profile{}, e
	}
	p.Archived = archived
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	// Exact root, lease, active data identity and recovery proof are checked
	// before and after publication by commitContext. Only confirmed visible
	// results may return a receipt, including known durability uncertainty.
	if e = s.commitContext(ctx, next, validate); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	}
	return p, e
}
