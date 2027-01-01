package profiledb

import (
	"context"
	"encoding/hex"
	"errors"
)

// MetadataSQLiteCounts contains only aggregate, schema-bounded information.
// No row data, names, paths, source digest, individual numbers or bytes escape.
type MetadataSQLiteCounts struct {
	ActiveProfiles     int `json:"activeProfiles"`
	ArchivedProfiles   int `json:"archivedProfiles"`
	Groups             int `json:"groups"`
	RetiredDirectories int `json:"retiredDirectories"`
	GroupImportBatches int `json:"groupImportBatches"`
	GroupImportRows    int `json:"groupImportRows"`
	ProfileImports     int `json:"profileImports"`
}

var ErrMetadataSQLiteChanged = errors.New("preview metadata source changed")

// MetadataSQLiteCheck is a single-caller, short-lived frozen read. Its
// independent file descriptor prevents inode reuse while the store permits
// other operations. It is not a capability to mutate or restore metadata.
// Trusted Go orchestration owns Close and must Confirm after Convert.
type MetadataSQLiteCheck struct {
	store                *Store
	raw                  []byte
	proof                stateProof
	attempted, converted bool
}

// CaptureMetadataSQLiteCheck reads an already opened store, never opening
// or initializing one. No browser directory content is read.
func (s *Store) CaptureMetadataSQLiteCheck(ctx context.Context) (*MetadataSQLiteCheck, error) {
	if ctx == nil {
		return nil, ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	if !s.mu.TryLock() {
		return nil, ErrBusy
	}
	defer s.mu.Unlock()
	if s.closed || s.invalid {
		return nil, ErrClosed
	}
	if e := s.checkState(); e != nil {
		return nil, e
	}
	raw, p, e := readFileProof(s.root, stateName, true)
	if e != nil {
		return nil, e
	}
	fail := func(e error) (*MetadataSQLiteCheck, error) { p.release(); return nil, e }
	if !s.proof.matches(p) {
		return fail(ErrMetadataSQLiteChanged)
	}
	if e = s.checkState(); e != nil {
		return fail(e)
	}
	if e = ctx.Err(); e != nil {
		return fail(e)
	}
	return &MetadataSQLiteCheck{store: s, raw: raw, proof: p}, nil
}
func (c *MetadataSQLiteCheck) Close() {
	if c == nil {
		return
	}
	c.proof.release()
	c.raw = nil
	c.store = nil
}

// Convert runs only in memory, after the caller releases operation locks.
// A successful conversion is tentative until Confirm verifies the source.
func (c *MetadataSQLiteCheck) Convert(ctx context.Context) (MetadataSQLiteCounts, error) {
	if ctx == nil || c == nil || c.store == nil || c.attempted {
		return MetadataSQLiteCounts{}, ErrInvalid
	}
	store := c.store
	if !store.metadataSQLiteWork.TryLock() {
		return MetadataSQLiteCounts{}, ErrBusy
	}
	defer store.metadataSQLiteWork.Unlock()
	state, _, e := c.convertFrozen(ctx)
	if e != nil {
		return MetadataSQLiteCounts{}, e
	}
	return metadataSQLiteCounts(state), nil
}

// convertFrozen is shared with the opaque export candidate preparation; the
// check-only caller discards the image and never receives row metadata.
func (c *MetadataSQLiteCheck) convertFrozen(ctx context.Context) (snapshot, []byte, error) {
	if ctx == nil || c == nil || c.store == nil || c.attempted {
		return snapshot{}, nil, ErrInvalid
	}
	c.attempted = true
	if e := ctx.Err(); e != nil {
		return snapshot{}, nil, e
	}
	state, e := decodeState(c.raw)
	c.raw = nil
	if e != nil {
		return snapshot{}, nil, e
	}
	image, e := encodeMetadataSQLite(ctx, state, hex.EncodeToString(c.proof.digest[:]))
	if e != nil {
		return snapshot{}, nil, e
	}
	c.converted = true
	return state, image, nil
}
func metadataSQLiteCounts(s snapshot) MetadataSQLiteCounts {
	out := MetadataSQLiteCounts{Groups: len(s.Groups), RetiredDirectories: len(s.RetiredDataDirs), GroupImportBatches: len(s.GroupImports), ProfileImports: len(s.ProfileImports)}
	for _, p := range s.Profiles {
		if p.Archived {
			out.ArchivedProfiles++
		} else {
			out.ActiveProfiles++
		}
	}
	for _, g := range s.GroupImports {
		out.GroupImportRows += len(g.Groups)
	}
	return out
}

// Confirm must run under the caller's operation lock after Convert. It
// proves the currently open store still contains the exact captured source.
func (c *MetadataSQLiteCheck) Confirm(ctx context.Context) error {
	if ctx == nil || c == nil || c.store == nil || !c.converted {
		return ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	s := c.store
	if !s.mu.TryLock() {
		return ErrBusy
	}
	defer s.mu.Unlock()
	if s.closed || s.invalid || !s.proof.matches(c.proof) {
		return ErrMetadataSQLiteChanged
	}
	if e := s.checkState(); e != nil {
		return ErrMetadataSQLiteChanged
	}
	return ctx.Err()
}
