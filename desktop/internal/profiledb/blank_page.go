package profiledb

import "errors"

// BlankPagePreference is intentionally boolean: no strings, arbitrary URLs,
// scripts, or flags can enter persisted launch requests. The zero value is the
// old behavior. Explicit null is corrupt rather than an implicit reset.
type BlankPagePreference bool

func (p *BlankPagePreference) UnmarshalJSON(raw []byte) error {
	switch string(raw) {
	case "false":
		*p = false
	case "true":
		*p = true
	default:
		return ErrInvalid
	}
	return nil
}

// SetProfileOpenBlankPage changes only a profile's next-launch request and its
// revision. It neither touches browser data nor starts/stops the browser. The
// same expected revision is required for a no-op, and an archived profile
// cannot be edited until restored. Existing generation changes retain the
// latest profile metadata via the normal revision/pin transaction.
func (s *Store) SetProfileOpenBlankPage(id string, expected Revision, wanted bool) (Profile, error) {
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
	if bool(p.OpenBlankPage) == wanted {
		return p, nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.OpenBlankPage = BlankPagePreference(wanted)
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	if e := s.commit(next, nil); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	} else {
		return p, e
	}
}
