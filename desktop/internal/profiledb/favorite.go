package profiledb

import "errors"

// SetProfileFavorite changes only one local display metadata bit. The
// browser pin, owned data directory and all other records remain unchanged.
// An exact expected revision is required even for a no-op.
//
// ErrDurabilityUncertain may accompany the confirmed visible new record.
// ErrPublicationUnconfirmed and all pre-publication failures return no
// record receipt; the caller must reconcile instead of replaying.
func (s *Store) SetProfileFavorite(id string, expected Revision, favorite bool) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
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
	if p.Archived {
		return Profile{}, ErrProfileArchived
	}
	if p.Favorite == favorite {
		return p, nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.Favorite = favorite
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	if e := s.commit(next, nil); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	} else {
		return p, e
	}
}
