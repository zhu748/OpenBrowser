package profiledb

// Numbers belong to this preview catalog lineage only. Zero is the internal
// representation of absent metadata, never an assignable number.
func (s snapshot) validatePreviewNumbers() bool {
	if s.PreviewNumberHighWater > maxRevisions {
		return false
	}
	seen := make(map[uint64]string, len(s.Profiles)+len(s.ProfileImports))
	claim := func(id string, n uint64) bool {
		if n == 0 {
			return true
		}
		if n > s.PreviewNumberHighWater {
			return false
		}
		if existing, ok := seen[n]; ok && existing != id {
			return false
		}
		seen[n] = id
		return true
	}
	for id, p := range s.Profiles {
		if !claim(id, p.PreviewNumber) {
			return false
		}
	}
	for _, proof := range s.ProfileImports {
		// An old proof and old target must both remain unknown. A recorded
		// import number is also reserved after removal of its target.
		if p, ok := s.Profiles[proof.TargetProfileID]; ok && p.PreviewNumber != proof.PreviewNumber {
			return false
		}
		if !claim(proof.TargetProfileID, proof.PreviewNumber) {
			return false
		}
	}
	return true
}

// All snapshot writers share this transition guard: existing profiles never
// change their number (including an unknown number); exactly one fresh
// profile can allocate the next positive integer. A deletion only removes
// the row, not the high-water mark or an import's immutable number.
func (s snapshot) validPreviewNumberTransition(next snapshot) bool {
	if next.PreviewNumberHighWater < s.PreviewNumberHighWater {
		return false
	}
	added := 0
	for id, p := range next.Profiles {
		if old, ok := s.Profiles[id]; ok {
			if old.PreviewNumber != p.PreviewNumber {
				return false
			}
		} else {
			added++
			if added > 1 || s.PreviewNumberHighWater >= maxRevisions ||
				p.PreviewNumber != s.PreviewNumberHighWater+1 {
				return false
			}
		}
	}
	for key, proof := range s.ProfileImports {
		if newProof, ok := next.ProfileImports[key]; !ok || newProof != proof {
			return false
		}
	}
	for key, proof := range next.ProfileImports {
		if _, old := s.ProfileImports[key]; old {
			continue
		}
		if _, existed := s.Profiles[proof.TargetProfileID]; existed {
			return false
		}
		p, exists := next.Profiles[proof.TargetProfileID]
		if !exists || p.PreviewNumber == 0 || p.PreviewNumber != proof.PreviewNumber {
			return false
		}
	}
	return next.PreviewNumberHighWater == s.PreviewNumberHighWater+uint64(added)
}
