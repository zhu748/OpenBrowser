package profilebackup

import (
	"context"
	"errors"
)

type InventoryEntry struct {
	ID         string    `json:"id"`
	Manifest   *Manifest `json:"manifest,omitempty"`
	Diagnostic string    `json:"diagnostic,omitempty"`
}

// Inventory enumerates published snapshot receipts for crash reconciliation.
// It checks metadata but deliberately does not claim payload verification; use
// Verify or StageRestore to hash payloads. Interrupted stages are not backups.
func (s *Store) Inventory(ctx context.Context) ([]InventoryEntry, error) {
	r, release, e := s.acquire(ctx)
	if e != nil {
		return nil, e
	}
	defer release()
	collection, e := r.collection(snapshotDir)
	if e != nil {
		return nil, e
	}
	entries, e := boundedReadDir(ctx, collection, ".", maxEntries)
	if e != nil {
		return nil, e
	}
	result := make([]InventoryEntry, 0)
	for _, entry := range entries {
		if e = ctx.Err(); e != nil {
			return nil, e
		}
		if !identifier.MatchString(entry.Name()) {
			continue
		}
		v := InventoryEntry{ID: entry.Name()}
		m, copied, err := snapshot(r, v.ID)
		if err != nil {
			v.Diagnostic = "backup metadata unavailable"
			for _, known := range []error{ErrInvalid, ErrUnsafe, ErrChanged, ErrCapacity, ErrIntegrity} {
				if errors.Is(err, known) {
					v.Diagnostic = known.Error()
					break
				}
			}
		} else {
			copied.close()
			v.Manifest = &m
		}
		result = append(result, v)
	}
	if e = r.validate(); e != nil {
		return nil, e
	}
	return result, ctx.Err()
}
