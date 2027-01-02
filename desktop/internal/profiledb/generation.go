package profiledb

import (
	"errors"
	"os"
	"path/filepath"
)

// GenerationCandidate is a single-use, process-local capability that only a
// Store can allocate and admit. It is never returned from a renderer binding.
// No caller-supplied path or data directory ID is accepted by the Store.
const maxPendingGenerations = 32

type GenerationCandidate struct {
	source                                          Profile
	target                                          KernelPin
	dataDirID                                       string
	sourceDir, dir                                  string
	rootIdentity, sourceIdentity, candidateIdentity os.FileInfo
	pinned                                          []*os.File
}

func (c *GenerationCandidate) ProfileID() string        { return c.source.ID }
func (c *GenerationCandidate) SourceRevision() Revision { return c.source.Revision }
func (c *GenerationCandidate) SourceDirectory() string  { return c.sourceDir }
func (c *GenerationCandidate) Directory() string        { return c.dir }
func (c *GenerationCandidate) DataDirID() string        { return c.dataDirID }
func (c *GenerationCandidate) TargetPin() KernelPin     { return c.target }

// PrepareGeneration reserves a new, private, empty directory under the
// managed browser-data root. It does not copy, delete or publish any browser
// data. The trusted caller must hold a stopped-profile lease throughout
// preparation, population, validation and pointer publication.
func (s *Store) PrepareGeneration(id string, expected Revision, target KernelPin) (*GenerationCandidate, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return nil, e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return nil, ErrNotFound
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return nil, e
	}
	if p.Archived {
		return nil, ErrProfileArchived
	}
	if !validPin(target) {
		return nil, ErrInvalid
	}
	if p.Family != target.Family {
		return nil, ErrFamilyChange
	}
	if p.ProfileDraft.Pin() == target {
		return nil, ErrGenerationUnchanged
	}
	if s.generations[id] != nil {
		return nil, ErrCandidatePending
	}
	if len(s.generations) >= maxPendingGenerations {
		return nil, ErrCapacity
	}
	if len(s.state.Profiles)+len(s.state.RetiredDataDirs) >= maxRows {
		return nil, ErrCapacity
	}
	rootInfo := s.dataID
	source, e := s.checkActive(p.DataDirID)
	if e != nil {
		return nil, e
	}
	var dataID string
	var reserved bool
	for attempt := 0; attempt < 16; attempt++ {
		dataID, e = s.newID()
		if e != nil {
			return nil, e
		}
		e = s.data.Mkdir(dataID, 0700)
		if errors.Is(e, os.ErrExist) {
			continue
		}
		if e != nil {
			return nil, e
		}
		reserved = true
		break
	}
	if !reserved {
		return nil, ErrCandidateInvalid
	}
	info, e := s.visibleDataDirectory(dataID, nil, true)
	if e != nil {
		return nil, ErrCandidateInvalid
	}
	c := &GenerationCandidate{source: p, target: target, dataDirID: dataID, sourceDir: filepath.Join(s.DataRoot(), p.DataDirID), dir: filepath.Join(s.DataRoot(), dataID), rootIdentity: rootInfo, sourceIdentity: source, candidateIdentity: info}
	// Keep directory handles alive until this capability is consumed or
	// discarded. On platforms with reusable inode numbers, a removed
	// directory cannot be recreated with the held directory's identity.
	for _, item := range []struct {
		name string
		old  os.FileInfo
	}{
		{".", rootInfo}, {p.DataDirID, source}, {dataID, info},
	} {
		f, e := s.data.Open(item.name)
		if e != nil {
			c.release()
			return nil, ErrCandidateInvalid
		}
		c.pinned = append(c.pinned, f)
		st, e := f.Stat()
		if e != nil || !safeDir(st) || !os.SameFile(st, item.old) {
			c.release()
			return nil, ErrCandidateInvalid
		}
	}
	if !s.candidateDirectoriesMatch(c) {
		c.release()
		return nil, ErrCandidateInvalid
	}
	if e = s.syncDirectory(s.data, "."); e != nil {
		c.release()
		return nil, e
	}
	if e = s.checkState(); e != nil {
		c.release()
		return nil, e
	}
	if !s.candidateDirectoriesMatch(c) {
		c.release()
		return nil, ErrCandidateInvalid
	}
	if s.generations == nil {
		s.generations = make(map[string]*GenerationCandidate)
	}
	s.generations[id] = c
	return c, nil
}

func privateCandidateDir(info os.FileInfo) bool {
	return safeDir(info) && owned(info, true)
}
func (s *Store) candidateDirectoriesMatch(c *GenerationCandidate) bool {
	if c == nil || s.verifyIdentity() != nil || !idPattern.MatchString(c.source.DataDirID) || !idPattern.MatchString(c.dataDirID) || c.source.DataDirID == c.dataDirID ||
		c.sourceDir != filepath.Join(s.DataRoot(), c.source.DataDirID) || c.dir != filepath.Join(s.DataRoot(), c.dataDirID) || s.dataID == nil || c.rootIdentity == nil || !os.SameFile(s.dataID, c.rootIdentity) {
		return false
	}
	if len(c.pinned) != 3 {
		return false
	}
	for n, check := range []struct {
		id       string
		identity os.FileInfo
		private  bool
	}{
		{".", c.rootIdentity, false}, {c.source.DataDirID, c.sourceIdentity, false}, {c.dataDirID, c.candidateIdentity, true},
	} {
		st, e := c.pinned[n].Stat()
		if e != nil || !safeDir(st) || check.identity == nil || !os.SameFile(st, check.identity) || (check.private && !privateCandidateDir(st)) {
			return false
		}
		if check.id != "." {
			if _, e = s.visibleDataDirectory(check.id, check.identity, check.private); e != nil {
				return false
			}
		}
	}
	return true
}

// DiscardGeneration releases an uncommitted capability without touching its
// directory. It is idempotent; invalid, foreign, consumed and nil values do
// nothing. Interrupted processes may leave an unreferenced private copy;
// later allocations use exclusive mkdir and never adopt it automatically.
func (s *Store) DiscardGeneration(c *GenerationCandidate) {
	if c == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.generations[c.source.ID] == c {
		delete(s.generations, c.source.ID)
		c.release()
	}
}

func (c *GenerationCandidate) release() {
	for _, f := range c.pinned {
		_ = f.Close()
	}
	c.pinned = nil
}

// CommitGeneration consumes its candidate on every attempt. The validator
// is mandatory, supplied by trusted backup orchestration, and must verify
// the exact staged tree against the selected sealed backup while a
// stopped-profile lease is held. It runs synchronously under the store lock
// and MUST NOT call back into this Store, nor modify either directory.
// File-content durability is the orchestrator's responsibility. The Store
// rechecks both directory identities and syncs directory metadata, then
// publishes the new pin/data directory/revision and old-directory retirement
// in a single metadata transaction. No actual directory is removed or moved.
func (s *Store) CommitGeneration(c *GenerationCandidate, validate func(dir string) error) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Profile{}, ErrClosed
	}
	if c == nil || s.generations[c.source.ID] != c {
		return Profile{}, ErrCandidateInvalid
	}
	delete(s.generations, c.source.ID)
	defer c.release()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	p, ok := s.state.Profiles[c.source.ID]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if e := checkRevision(p.Revision, c.source.Revision); e != nil {
		return Profile{}, e
	}
	if p.Archived {
		return Profile{}, ErrProfileArchived
	}
	if !sameProfile(p, c.source) {
		return Profile{}, ErrCandidateInvalid
	}
	if !validPin(c.target) {
		return Profile{}, ErrInvalid
	}
	if p.Family != c.target.Family {
		return Profile{}, ErrFamilyChange
	}
	if p.ProfileDraft.Pin() == c.target {
		return Profile{}, ErrGenerationUnchanged
	}
	if len(s.state.Profiles)+len(s.state.RetiredDataDirs) >= maxRows {
		return Profile{}, ErrCapacity
	}
	if s.state.RetiredDataDirs[c.dataDirID] {
		return Profile{}, ErrCandidateInvalid
	}
	for _, other := range s.state.Profiles {
		if other.DataDirID == c.dataDirID {
			return Profile{}, ErrCandidateInvalid
		}
	}
	if validate == nil || !s.candidateDirectoriesMatch(c) {
		return Profile{}, ErrCandidateInvalid
	}
	if e := validate(c.dir); e != nil {
		return Profile{}, ErrCandidateValidation
	}
	if !s.candidateDirectoriesMatch(c) {
		return Profile{}, ErrCandidateInvalid
	}
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	if e := s.syncDirectory(s.data, c.dataDirID); e != nil {
		return Profile{}, e
	}
	if e := s.syncDirectory(s.data, "."); e != nil {
		return Profile{}, e
	}
	if !s.candidateDirectoriesMatch(c) {
		return Profile{}, ErrCandidateInvalid
	}
	p.Version = c.target.Version
	p.KernelDigest = c.target.KernelDigest
	p.DataDirID = c.dataDirID
	p.Revision++
	next := s.state.copy()
	next.Profiles[p.ID] = p
	next.RetiredDataDirs[c.source.DataDirID] = true
	active, e := s.rememberActive(c.dataDirID, c.candidateIdentity)
	if e != nil {
		return Profile{}, e
	}
	adopted := false
	defer func() {
		if !adopted {
			active.release()
		}
	}()
	identityCheck := func() error {
		if !s.candidateDirectoriesMatch(c) {
			return ErrCandidateInvalid
		}
		return nil
	}
	if e := s.commit(next, identityCheck); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	} else {
		s.forgetActive(c.source.DataDirID)
		s.activeDirs[c.dataDirID] = active
		adopted = true
		return p, e
	}
}

// CheckGenerationDirectory lets trusted backup orchestration prove its opened
// destination is exactly the current, reserved, unpublished candidate before
// and after copying. It must not be called from CommitGeneration's validator,
// which already holds the Store mutex. The stopped-data lease is separate.
func (s *Store) CheckGenerationDirectory(c *GenerationCandidate, held *os.Root) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return e
	}
	if c == nil || s.generations[c.source.ID] != c || held == nil {
		return ErrCandidateInvalid
	}
	p, ok := s.state.Profiles[c.source.ID]
	if !ok {
		return ErrNotFound
	}
	if e := checkRevision(p.Revision, c.source.Revision); e != nil {
		return e
	}
	if p.Archived {
		return ErrProfileArchived
	}
	if !sameProfile(p, c.source) || !s.candidateDirectoriesMatch(c) {
		return ErrCandidateInvalid
	}
	actual, e := held.Stat(".")
	if e != nil || !privateCandidateDir(actual) || !os.SameFile(actual, c.candidateIdentity) {
		return ErrCandidateInvalid
	}
	if !s.candidateDirectoriesMatch(c) {
		return ErrCandidateInvalid
	}
	return s.checkState()
}
