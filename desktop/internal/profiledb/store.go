package profiledb

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
)

const (
	stateName   = "preview-profiles-v1.json"
	lockName    = "preview-profiles-v1.lock"
	browserData = "browser-data"
)

// Store owns a dedicated directory and an exclusive, non-inheritable OS file
// lock for its lifetime. Close must be called on desktop shutdown.
type Store struct {
	mu            sync.Mutex
	root          *os.Root
	dir           string
	lock          *os.File
	state         snapshot
	closed        bool
	replace       func(*Store, string) error
	syncDirectory func(*os.Root, string) error
	generations   map[string]*GenerationCandidate
}

// Open requires an absolute application-owned, deliberately separate preview
// directory. Existing unidentified directories are refused, not initialized.
func Open(dir string) (*Store, error) {
	if !filepath.IsAbs(dir) {
		return nil, ErrInvalid
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	info, e := os.Lstat(dir)
	if e != nil {
		return nil, e
	}
	if !safeDir(info) {
		return nil, ErrInvalid
	}
	dir, e = filepath.EvalSymlinks(dir)
	if e != nil {
		return nil, e
	}
	r, e := os.OpenRoot(dir)
	if e != nil {
		return nil, e
	}
	s := &Store{root: r, dir: dir, replace: replaceState, syncDirectory: syncDir}
	// Before creating even a lock file, refuse an unidentified nonempty
	// directory (including a live legacy root entered by mistake).
	if _, err := r.Lstat(stateName); errors.Is(err, os.ErrNotExist) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			_ = r.Close()
			return nil, err
		}
		// An existing lock may belong to a cooperating first-time writer.
		// Defer any judgment about its pending staging file until locked.
		var knownLock bool
		for _, en := range entries {
			knownLock = knownLock || en.Name() == lockName
		}
		if len(entries) > 0 && !knownLock {
			_ = r.Close()
			return nil, ErrCorrupt
		}
	} else if err != nil {
		_ = r.Close()
		return nil, err
	}
	fail := func(e error) (*Store, error) { s.Close(); return nil, e }
	// Only an absent lock can be created. Never open a nonregular path.
	if info, e = r.Lstat(lockName); e == nil {
		if !info.Mode().IsRegular() {
			return fail(ErrCorrupt)
		}
	} else if !errors.Is(e, os.ErrNotExist) {
		return fail(e)
	}
	s.lock, e = r.OpenFile(lockName, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return fail(e)
	}
	if info, e = s.lock.Stat(); e != nil || !info.Mode().IsRegular() {
		return fail(ErrCorrupt)
	}
	locked, e := lockExclusive(s.lock)
	if e != nil {
		return fail(e)
	}
	if !locked {
		return fail(ErrBusy)
	}
	state, e := readState(r)
	if errors.Is(e, os.ErrNotExist) {
		entries, e := os.ReadDir(dir)
		if e != nil {
			return fail(e)
		}
		for _, en := range entries {
			if en.Name() != lockName {
				return fail(ErrCorrupt)
			}
		}
		s.state = emptySnapshot()
		if e = s.commit(s.state); e != nil {
			return fail(e)
		}
	} else if e != nil {
		return fail(e)
	} else {
		s.state = state
	}
	if info, e = r.Lstat(browserData); errors.Is(e, os.ErrNotExist) {
		// Profiles must not point to newly recreated empty data after loss.
		if len(s.state.Profiles) > 0 || len(s.state.RetiredDataDirs) > 0 {
			return fail(ErrCorrupt)
		}
		if e = r.Mkdir(browserData, 0700); e != nil {
			return fail(e)
		}
		if e = s.syncDirectory(r, "."); e != nil {
			return fail(e)
		}
	} else if e != nil || !safeDir(info) {
		return fail(ErrCorrupt)
	}
	for _, p := range s.state.Profiles {
		if info, e := r.Lstat(filepath.Join(browserData, p.DataDirID)); e != nil || !safeDir(info) {
			return fail(ErrCorrupt)
		}
	}
	return s, nil
}

func safeDir(info os.FileInfo) bool {
	return info.IsDir() && info.Mode()&os.ModeSymlink == 0 && (runtime.GOOS == "windows" || info.Mode().Perm()&0022 == 0)
}
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	for _, c := range s.generations {
		c.release()
	}
	s.generations = nil
	var errs []error
	if s.lock != nil {
		errs = append(errs, s.lock.Close())
	}
	errs = append(errs, s.root.Close())
	return errors.Join(errs...)
}
func (s *Store) DataRoot() string { return filepath.Join(s.dir, browserData) }
func (s *Store) newID() (string, error) {
	for i := 0; i < 16; i++ {
		var bytes [16]byte
		if _, e := rand.Read(bytes[:]); e != nil {
			return "", e
		}
		id := hex.EncodeToString(bytes[:])
		if _, ok := s.state.Groups[id]; ok {
			continue
		}
		if _, ok := s.state.Profiles[id]; ok {
			continue
		}
		if s.state.RetiredDataDirs[id] {
			continue
		}
		exists := false
		for _, c := range s.generations {
			if c.dataDirID == id {
				exists = true
				break
			}
		}
		for _, p := range s.state.Profiles {
			if p.DataDirID == id {
				exists = true
				break
			}
		}
		if exists {
			continue
		}
		return id, nil
	}
	return "", errors.New("unable to allocate unique preview ID")
}

func (s *Store) ListGroups() ([]Group, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrClosed
	}
	ids := slices.Sorted(maps.Keys(s.state.Groups))
	result := make([]Group, 0, len(ids))
	for _, id := range ids {
		result = append(result, s.state.Groups[id])
	}
	return result, nil
}
func (s *Store) GetGroup(id string) (Group, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Group{}, ErrClosed
	}
	g, ok := s.state.Groups[id]
	if !ok {
		return Group{}, ErrNotFound
	}
	return g, nil
}
func (s *Store) CreateGroup(name string) (Group, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Group{}, ErrClosed
	}
	if !validName(name) {
		return Group{}, ErrInvalid
	}
	if len(s.state.Groups) >= maxRows {
		return Group{}, ErrCapacity
	}
	id, e := s.newID()
	if e != nil {
		return Group{}, e
	}
	g := Group{ID: id, Name: name, Revision: 1}
	next := s.state.copy()
	next.Groups[id] = g
	if err := s.commit(next); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
		return Group{}, err
	} else {
		return g, err
	}
}
func (s *Store) UpdateGroup(id string, expected Revision, name string) (Group, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Group{}, ErrClosed
	}
	g, ok := s.state.Groups[id]
	if !ok {
		return Group{}, ErrNotFound
	}
	if e := checkRevision(g.Revision, expected); e != nil {
		return Group{}, e
	}
	if !validName(name) {
		return Group{}, ErrInvalid
	}
	if g.Name == name {
		return g, nil
	}
	g.Name = name
	g.Revision++
	next := s.state.copy()
	next.Groups[id] = g
	if err := s.commit(next); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
		return Group{}, err
	} else {
		return g, err
	}
}
func (s *Store) DeleteGroup(id string, expected Revision) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrClosed
	}
	g, ok := s.state.Groups[id]
	if !ok {
		return ErrNotFound
	}
	if e := checkRevision(g.Revision, expected); e != nil {
		return e
	}
	for _, p := range s.state.Profiles {
		if p.GroupID == id {
			return ErrGroupInUse
		}
	}
	next := s.state.copy()
	delete(next.Groups, id)
	return s.commit(next)
}
func (s *Store) ListProfiles() ([]Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrClosed
	}
	ids := slices.Sorted(maps.Keys(s.state.Profiles))
	result := make([]Profile, 0, len(ids))
	for _, id := range ids {
		result = append(result, s.state.Profiles[id])
	}
	return result, nil
}
func (s *Store) GetProfile(id string) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Profile{}, ErrClosed
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	return p, nil
}
func (s *Store) validateDraft(d ProfileDraft) error {
	if !validDraft(d) {
		return ErrInvalid
	}
	if d.GroupID != "" {
		if _, ok := s.state.Groups[d.GroupID]; !ok {
			return ErrNotFound
		}
	}
	return nil
}
func (s *Store) CreateProfile(d ProfileDraft) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Profile{}, ErrClosed
	}
	if e := s.validateDraft(d); e != nil {
		return Profile{}, e
	}
	if len(s.state.Profiles)+len(s.state.RetiredDataDirs) >= maxRows {
		return Profile{}, ErrCapacity
	}
	if info, err := s.root.Lstat(browserData); err != nil || !safeDir(info) {
		return Profile{}, ErrCorrupt
	}
	id, e := s.newID()
	if e != nil {
		return Profile{}, e
	}
	var dataID, rel string
	for attempts := 0; attempts < 16; attempts++ {
		dataID, e = s.newID()
		if e != nil {
			return Profile{}, e
		}
		if dataID == id {
			continue
		}
		rel = filepath.Join(browserData, dataID)
		e = s.root.Mkdir(rel, 0700)
		if errors.Is(e, os.ErrExist) {
			continue
		}
		if e != nil {
			return Profile{}, e
		}
		break
	}
	if e != nil || dataID == id {
		return Profile{}, errors.New("unable to reserve isolated preview data directory")
	}
	if e = s.syncDirectory(s.root, browserData); e != nil {
		return Profile{}, e
	}
	p := Profile{ID: id, ProfileDraft: d, DataDirID: dataID, Revision: 1}
	next := s.state.copy()
	next.Profiles[id] = p
	// An unpublished failure may leave a private empty directory. Never reuse
	// or delete it speculatively; a later allocation uses exclusive mkdir.
	if err := s.commit(next); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
		return Profile{}, err
	} else {
		return p, err
	}
}
func (s *Store) UpdateProfile(id string, expected Revision, d ProfileDraft) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Profile{}, ErrClosed
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	if e := s.validateDraft(d); e != nil {
		return Profile{}, e
	}
	if p.Family != d.Family {
		return Profile{}, ErrFamilyChange
	}
	if p.ProfileDraft.Pin() != d.Pin() {
		return Profile{}, ErrGenerationRequired
	}
	if p.ProfileDraft == d {
		return p, nil
	}
	p.ProfileDraft = d
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	if err := s.commit(next); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
		return Profile{}, err
	} else {
		return p, err
	}
}

// DeleteProfile removes metadata only. Browser data remains untouched and
// its ID is retired permanently; later profiles cannot adopt that directory.
func (s *Store) DeleteProfile(id string, expected Revision) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrClosed
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return ErrNotFound
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return e
	}
	next := s.state.copy()
	delete(next.Profiles, id)
	next.RetiredDataDirs[p.DataDirID] = true
	return s.commit(next)
}

// PrepareDataDir resolves only the persisted, revision-checked data ID. It
// never creates a replacement for a missing directory. Call from trusted
// backend immediately before launch, not as an unrestricted path binding.
func (s *Store) PrepareDataDir(id string, expected Revision) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return "", ErrClosed
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return "", ErrNotFound
	}
	if p.Revision != expected {
		return "", ErrStale
	}
	for _, name := range []string{browserData, filepath.Join(browserData, p.DataDirID)} {
		info, e := s.root.Lstat(name)
		if e != nil || !safeDir(info) {
			return "", fmt.Errorf("%w: browser data directory missing or invalid", ErrCorrupt)
		}
	}
	return filepath.Join(s.DataRoot(), p.DataDirID), nil
}
