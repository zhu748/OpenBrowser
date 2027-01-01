package profiledb

import (
	"maps"
	"slices"
)

// ListActiveSnapshot returns the active profile metadata and complete group
// inventory from the same verified local state observation. All rows are
// scalar value copies, sorted by ID. Archived records are deliberately absent
// from the profile list; their groups remain in the complete group catalog.
//
// This trusted-backend-only method performs exactly one bounded state proof
// under Store.mu, with the same identity and byte checks as either individual
// list reader. It neither mutates the store nor resolves browser data paths.
// Existing ListProfiles remains the all-record reader for backend recovery.
func (s *Store) ListActiveSnapshot() ([]Profile, []Group, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return nil, nil, e
	}
	// Open and commit already validate these invariants. Fail closed if the
	// retained catalog ever violates the bounds or group association; a
	// partial list would not be an authoritative observation.
	if s.state.Profiles == nil || s.state.Groups == nil || s.state.RetiredDataDirs == nil ||
		len(s.state.Profiles) > maxRows || len(s.state.Groups) > maxRows ||
		len(s.state.RetiredDataDirs) > maxRows-len(s.state.Profiles) {
		return nil, nil, ErrCorrupt
	}
	activeIDs := make([]string, 0, len(s.state.Profiles))
	for id, p := range s.state.Profiles {
		if p.ID != id {
			return nil, nil, ErrCorrupt
		}
		if p.GroupID != "" {
			if _, ok := s.state.Groups[p.GroupID]; !ok {
				return nil, nil, ErrCorrupt
			}
		}
		if !p.Archived {
			activeIDs = append(activeIDs, id)
		}
	}
	slices.Sort(activeIDs)
	profiles := make([]Profile, 0, len(activeIDs))
	for _, id := range activeIDs {
		profiles = append(profiles, s.state.Profiles[id])
	}
	groupIDs := slices.Sorted(maps.Keys(s.state.Groups))
	groups := make([]Group, 0, len(groupIDs))
	for _, id := range groupIDs {
		g := s.state.Groups[id]
		if g.ID != id {
			return nil, nil, ErrCorrupt
		}
		groups = append(groups, g)
	}
	return profiles, groups, nil
}
