package profiledb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"reflect"
	"sync"
)

// MetadataSQLiteCandidate is an inert, single-claim capability that can only
// be constructed by the existing frozen Store proof. It is private Go service
// plumbing, not a Wails DTO; never bind it or accept it from the renderer.
type MetadataSQLiteCandidate struct{ inner *metadataSQLiteCandidateState }
type metadataSQLiteCandidateState struct {
	mu                                 sync.Mutex
	source                             *MetadataSQLiteCheck
	gate                               *Store
	state                              snapshot
	body                               []byte
	sum                                [32]byte
	claimed, attempted, linked, closed bool
}

// MetadataSQLiteArtifactInfo is bounded manifest information without a path,
// source digest, names, raw receipt IDs, or any row data.
type MetadataSQLiteArtifactInfo struct {
	SourceSchema int                  `json:"sourceSchema"`
	TargetSchema int                  `json:"targetSchema"`
	Bytes        int64                `json:"bytes"`
	SHA256       string               `json:"sha256"`
	Counts       MetadataSQLiteCounts `json:"counts"`
}

func (c *MetadataSQLiteCheck) PrepareMetadataSQLiteCandidate(ctx context.Context) (*MetadataSQLiteCandidate, error) {
	if ctx == nil || c == nil || c.store == nil || c.attempted {
		return nil, ErrInvalid
	}
	store := c.store
	if !store.metadataSQLiteWork.TryLock() {
		return nil, ErrBusy
	}
	state, body, e := c.convertFrozen(ctx)
	if e != nil {
		store.metadataSQLiteWork.Unlock()
		return nil, e
	}
	// Transfer the retained source descriptor. The check is now consumed and
	// its Close cannot release another owner's handle.
	owned := &MetadataSQLiteCheck{store: c.store, proof: c.proof, attempted: true, converted: true}
	c.store = nil
	c.proof = stateProof{}
	return &MetadataSQLiteCandidate{inner: &metadataSQLiteCandidateState{source: owned, gate: store, state: state, body: body, sum: sha256.Sum256(body)}}, nil
}
func (s *metadataSQLiteCandidateState) closeLocked() {
	if s.closed {
		return
	}
	s.closed = true
	s.source.Close()
	s.gate.metadataSQLiteWork.Unlock()
	s.gate = nil
	s.source = nil
	s.body = nil
	s.state = snapshot{}
}
func (c *MetadataSQLiteCandidate) Close() {
	if c == nil || c.inner == nil {
		return
	}
	s := c.inner
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.claimed {
		s.closeLocked()
	}
}

// MetadataSQLitePublication is the trusted publisher's one-shot ownership of
// a previously frozen candidate. It cannot be created from arbitrary bytes.
type MetadataSQLitePublication struct{ inner *metadataSQLiteCandidateState }

func (c *MetadataSQLiteCandidate) Claim(ctx context.Context) (*MetadataSQLitePublication, error) {
	if ctx == nil || c == nil || c.inner == nil {
		return nil, ErrInvalid
	}
	s := c.inner
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.claimed {
		return nil, ErrInvalid
	}
	s.claimed = true
	if e := ctx.Err(); e != nil {
		s.closeLocked()
		return nil, e
	}
	return &MetadataSQLitePublication{inner: s}, nil
}
func (p *MetadataSQLitePublication) Close() {
	if p == nil || p.inner == nil {
		return
	}
	s := p.inner
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
}

// Material returns an independent image to the trusted fixed-name publisher.
// It must never be sent to the renderer, arbitrary path writers, or logged.
func (p *MetadataSQLitePublication) Material(ctx context.Context) ([]byte, MetadataSQLiteArtifactInfo, error) {
	if ctx == nil || p == nil || p.inner == nil {
		return nil, MetadataSQLiteArtifactInfo{}, ErrInvalid
	}
	s := p.inner
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.attempted {
		return nil, MetadataSQLiteArtifactInfo{}, ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return nil, MetadataSQLiteArtifactInfo{}, e
	}
	return bytes.Clone(s.body), MetadataSQLiteArtifactInfo{SourceSchema: 2, TargetSchema: 1, Bytes: int64(len(s.body)), SHA256: hex.EncodeToString(s.sum[:]), Counts: metadataSQLiteCounts(s.state)}, nil
}

// SourceScope returns only the trusted canonical app preview root identity
// to the native publisher so it can reject any overlapping target. Production
// opens profiledb under that dedicated parent. This is not a UI DTO.
func (p *MetadataSQLitePublication) SourceScope() (string, os.FileInfo, error) {
	if p == nil || p.inner == nil {
		return "", nil, ErrInvalid
	}
	s := p.inner
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.source == nil || s.source.store == nil {
		return "", nil, ErrInvalid
	}
	store := s.source.store
	return store.parentDir, store.parentID, nil
}

// VerifyImage accepts only the exact bytes generated from this candidate;
// it cannot be used to decode an arbitrary external SQLite database. A full
// independent decode and semantic equality check are still mandatory.
func (p *MetadataSQLitePublication) VerifyImage(ctx context.Context, body []byte) error {
	if ctx == nil || p == nil || p.inner == nil {
		return ErrInvalid
	}
	s := p.inner
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || !s.linked || !bytes.Equal(body, s.body) {
		return ErrCorrupt
	}
	got, e := decodeMetadataSQLite(ctx, body, hex.EncodeToString(s.source.proof.digest[:]))
	if e != nil {
		return e
	}
	if !reflect.DeepEqual(got, s.state) {
		return ErrCorrupt
	}
	return nil
}

// ConfirmCurrent allows read-only preflight and final independent confirmation
// of the protected source. It does not grant a publication or write anything.
func (p *MetadataSQLitePublication) ConfirmCurrent(ctx context.Context) error {
	if ctx == nil || p == nil || p.inner == nil {
		return ErrInvalid
	}
	s := p.inner
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrInvalid
	}
	return s.source.Confirm(ctx)
}

// PublishWhileCurrent permits one trusted short no-replace publication while
// the original Store mutation lock is held. The fixed callback must not
// re-enter this Store/candidate or access anything other than the verified
// private target stage. No encoding, chooser, or independent SQLite decoding
// belongs in this lock. After a possible link, caller must reconcile visible
// outcome and MUST NOT blindly retry even if this function returns an error.
func (p *MetadataSQLitePublication) PublishWhileCurrent(ctx context.Context, publish func() error) error {
	if ctx == nil || p == nil || p.inner == nil || publish == nil {
		return ErrInvalid
	}
	c := p.inner
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.attempted {
		return ErrInvalid
	}
	c.attempted = true
	if e := ctx.Err(); e != nil {
		return e
	}
	s := c.source.store
	if !s.mu.TryLock() {
		return ErrBusy
	}
	defer s.mu.Unlock()
	valid := func() bool {
		return !s.closed && !s.invalid && s.proof.matches(c.source.proof) && s.checkState() == nil
	}
	if !valid() {
		return ErrMetadataSQLiteChanged
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	e := publish()
	if !valid() {
		return ErrMetadataSQLiteChanged
	}
	if e == nil {
		c.linked = true
	}
	return e
}
