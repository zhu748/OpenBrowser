package profiledb

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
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
	if s.closed {
		return nil, ErrClosed
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return nil, ErrNotFound
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return nil, e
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
	rootInfo, e := s.root.Lstat(browserData)
	if e != nil || !safeDir(rootInfo) {
		return nil, ErrCorrupt
	}
	srcRel := filepath.Join(browserData, p.DataDirID)
	source, e := s.root.Lstat(srcRel)
	if e != nil || !safeDir(source) {
		return nil, ErrCorrupt
	}
	var dataID, rel string
	for attempt := 0; attempt < 16; attempt++ {
		dataID, e = s.newID()
		if e != nil {
			return nil, e
		}
		rel = filepath.Join(browserData, dataID)
		e = s.root.Mkdir(rel, 0700)
		if errors.Is(e, os.ErrExist) {
			continue
		}
		if e != nil {
			return nil, e
		}
		break
	}
	if e != nil || dataID == "" {
		return nil, ErrCandidateInvalid
	}
	info, e := s.root.Lstat(rel)
	if e != nil || !privateCandidateDir(info) {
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
		{browserData, rootInfo}, {srcRel, source}, {rel, info},
	} {
		f, e := s.root.Open(item.name)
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
	if e = s.syncDirectory(s.root, browserData); e != nil {
		c.release()
		return nil, e
	}
	if s.generations == nil {
		s.generations = make(map[string]*GenerationCandidate)
	}
	s.generations[id] = c
	return c, nil
}

func privateCandidateDir(info os.FileInfo) bool {
	return safeDir(info) && (runtime.GOOS == "windows" || info.Mode().Perm()&0077 == 0)
}
func (s *Store) candidateDirectoriesMatch(c *GenerationCandidate) bool {
	if !idPattern.MatchString(c.source.DataDirID) || !idPattern.MatchString(c.dataDirID) || c.source.DataDirID == c.dataDirID ||
		c.sourceDir != filepath.Join(s.DataRoot(), c.source.DataDirID) || c.dir != filepath.Join(s.DataRoot(), c.dataDirID) {
		return false
	}
	for _, check := range []struct {
		name     string
		identity os.FileInfo
		private  bool
	}{
		{browserData, c.rootIdentity, false},
		{filepath.Join(browserData, c.source.DataDirID), c.sourceIdentity, false},
		{filepath.Join(browserData, c.dataDirID), c.candidateIdentity, true},
	} {
		info, e := s.root.Lstat(check.name)
		if e != nil || !safeDir(info) || check.identity == nil || !os.SameFile(check.identity, info) || (check.private && !privateCandidateDir(info)) {
			return false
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
	p, ok := s.state.Profiles[c.source.ID]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if e := checkRevision(p.Revision, c.source.Revision); e != nil {
		return Profile{}, e
	}
	if p != c.source {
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
	if e := s.syncDirectory(s.root, filepath.Join(browserData, c.dataDirID)); e != nil {
		return Profile{}, e
	}
	if e := s.syncDirectory(s.root, browserData); e != nil {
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
	if e := s.commit(next); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	} else {
		return p, e
	}
}
