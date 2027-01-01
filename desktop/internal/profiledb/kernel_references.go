package profiledb

import "context"

// KernelReferences is a metadata-only point-in-time count of exact pins.
// It is not a deletion policy or an observation of browser processes,
// backup artifacts, templates, or any other workspace.
type KernelReferences struct {
	Active   int `json:"active"`
	Archived int `json:"archived"`
}

// CountKernelReferences observes all active and archived records under one
// state proof. It neither resolves browser paths nor modifies the store.
func (s *Store) CountKernelReferences(ctx context.Context, pin KernelPin) (KernelReferences, error) {
	if ctx == nil || !validPin(pin) {
		return KernelReferences{}, ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return KernelReferences{}, err
	}
	if !s.mu.TryLock() {
		return KernelReferences{}, ErrBusy
	}
	defer s.mu.Unlock()
	if err := s.checkState(); err != nil {
		return KernelReferences{}, err
	}
	if len(s.state.Profiles) > maxRows {
		return KernelReferences{}, ErrCorrupt
	}
	var result KernelReferences
	for id, p := range s.state.Profiles {
		if err := ctx.Err(); err != nil {
			return KernelReferences{}, err
		}
		if id != p.ID || !validPin(p.Pin()) {
			return KernelReferences{}, ErrCorrupt
		}
		if p.Pin() != pin {
			continue
		}
		if p.Archived {
			result.Archived++
		} else {
			result.Active++
		}
	}
	if err := ctx.Err(); err != nil {
		return KernelReferences{}, err
	}
	return result, nil
}
