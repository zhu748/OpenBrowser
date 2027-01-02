package profiledb

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
)

const (
	stateName   = "preview-profiles-v1.json"
	lockName    = "preview-profiles-v1.lock"
	browserData = "browser-data"
)

// Store owns a dedicated directory and an exclusive, non-inheritable OS file
// lock for its lifetime. Close must be called on desktop shutdown.
type Store struct {
	mu                       sync.Mutex
	metadataSQLiteWork       sync.Mutex // one bounded conversion/export owner per Store
	root, parent, data       *os.Root
	dir, parentDir, leaf     string
	rootID, parentID, dataID os.FileInfo
	activeDirs               map[string]*activeDirectoryIdentity
	lock                     *os.File
	state                    snapshot
	proof                    stateProof
	closed, invalid          bool
	replace                  func(*Store, string) error
	syncDirectory            func(*os.Root, string) error
	beforePublish            func(*Store, string) error // test-only boundary fault
	onStateProof             func()                     // test-only verification count
	generations              map[string]*GenerationCandidate
}

// Open requires an absolute application-owned dedicated preview directory
// under an already existing, trusted parent. It never creates unknown parents.
func Open(dir string) (*Store, error) {
	return openWithParentSync(dir, syncDir)
}

func openWithParentSync(dir string, syncParent func(*os.Root, string) error) (*Store, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || filepath.Dir(dir) == dir {
		return nil, ErrInvalid
	}
	parentDir, leaf := filepath.Dir(dir), filepath.Base(dir)
	pi, e := os.Lstat(parentDir)
	if e != nil || !safeDir(pi) {
		return nil, ErrInvalid
	}
	// Canonicalize ancestors once (e.g. the standard macOS /var alias);
	// the final parent and the store itself must be actual directories.
	parentDir, e = filepath.EvalSymlinks(parentDir)
	if e != nil {
		return nil, e
	}
	dir = filepath.Join(parentDir, leaf)
	parent, e := os.OpenRoot(parentDir)
	if e != nil {
		return nil, e
	}
	handedOff := false
	defer func() {
		if !handedOff {
			_ = parent.Close()
		}
	}()
	held, e := parent.Stat(".")
	if e != nil || !safeDir(held) || !os.SameFile(pi, held) {
		return nil, ErrInvalid
	}
	visible, e := os.Lstat(parentDir)
	if e != nil || !safeDir(visible) || !os.SameFile(held, visible) {
		return nil, ErrInvalid
	}
	created := false
	if e = parent.Mkdir(leaf, 0700); e == nil {
		created = true
		if e = syncParent(parent, "."); e != nil {
			return nil, e
		}
	} else if !errors.Is(e, os.ErrExist) {
		return nil, e
	}
	info, e := parent.Lstat(leaf)
	if e != nil || !safeDir(info) {
		return nil, ErrInvalid
	}
	r, e := parent.OpenRoot(leaf)
	if e != nil {
		return nil, e
	}
	s := &Store{root: r, parent: parent, dir: dir, parentDir: parentDir, leaf: leaf, rootID: info, parentID: held, replace: replaceState, syncDirectory: syncDir, activeDirs: map[string]*activeDirectoryIdentity{}}
	handedOff = true
	fail := func(e error) (*Store, error) { _ = s.Close(); return nil, e }
	if e = s.verifyRoot(); e != nil {
		return fail(e)
	}
	// Inspect the pinned directory before creating a lock. An already
	// initialized store with its lock missing is not a fresh store.
	_, stateErr := r.Lstat(stateName)
	_, lockErr := r.Lstat(lockName)
	if stateErr != nil && !errors.Is(stateErr, os.ErrNotExist) {
		return fail(stateErr)
	}
	if lockErr != nil && !errors.Is(lockErr, os.ErrNotExist) {
		return fail(lockErr)
	}
	if errors.Is(lockErr, os.ErrNotExist) {
		if stateErr == nil {
			return fail(ErrCorrupt)
		}
		entries, err := fs.ReadDir(r.FS(), ".")
		if err != nil {
			return fail(err)
		}
		var knownLock bool
		if len(entries) != 0 {
			// A cooperating initializer can create the lock between the
			// initial Lstat and this read; never create a missing lock for
			// an existing or otherwise unidentified store.
			for _, en := range entries {
				knownLock = knownLock || en.Name() == lockName
			}
			if !knownLock {
				return fail(ErrCorrupt)
			}
		}
		// A prior interrupted first mkdir may have failed its parent flush.
		if !created {
			if e = syncParent(parent, "."); e != nil {
				return fail(e)
			}
		}
		if e = s.verifyRoot(); e != nil {
			return fail(e)
		}
		if knownLock {
			s.lock, e = openRegular(r, lockName, os.O_RDWR)
		} else {
			s.lock, e = r.OpenFile(lockName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
			if errors.Is(e, os.ErrExist) {
				s.lock, e = openRegular(r, lockName, os.O_RDWR)
			}
		}
	} else {
		s.lock, e = openRegular(r, lockName, os.O_RDWR)
	}
	if e != nil {
		return fail(e)
	}
	if e = s.verifyLock(); e != nil {
		return fail(e)
	}
	locked, e := lockExclusive(s.lock)
	if e != nil {
		return fail(e)
	}
	if !locked {
		return fail(ErrBusy)
	}
	if e = s.verifyLock(); e != nil {
		return fail(e)
	}
	body, proof, e := readFileProof(r, stateName, true)
	if errors.Is(e, os.ErrNotExist) {
		entries, e := fs.ReadDir(r.FS(), ".")
		if e != nil {
			return fail(e)
		}
		for _, en := range entries {
			if en.Name() != lockName {
				return fail(ErrCorrupt)
			}
		}
		s.state = emptySnapshot()
		if e = s.commit(s.state, nil); e != nil {
			return fail(e)
		}
	} else if e != nil {
		return fail(e)
	} else {
		state, e := decodeState(body)
		if e != nil {
			proof.release()
			return fail(e)
		}
		s.state = state
		s.proof = proof
	}
	if e = s.checkState(); e != nil {
		return fail(e)
	}
	if info, e = r.Lstat(browserData); errors.Is(e, os.ErrNotExist) {
		// Never recreate data after loss, including a retired directory.
		if len(s.state.Profiles) > 0 || len(s.state.RetiredDataDirs) > 0 {
			return fail(ErrCorrupt)
		}
		if e = r.Mkdir(browserData, 0700); e != nil {
			return fail(e)
		}
		if e = s.syncDirectory(r, "."); e != nil {
			return fail(e)
		}
		info, e = r.Lstat(browserData)
	}
	if e != nil || !safeDir(info) {
		return fail(ErrCorrupt)
	}
	s.dataID = info
	s.data, e = r.OpenRoot(browserData)
	if e != nil {
		return fail(e)
	}
	if e = s.verifyIdentity(); e != nil {
		return fail(e)
	}
	for _, p := range s.state.Profiles {
		i, e := s.rememberActive(p.DataDirID, nil)
		if e != nil {
			return fail(e)
		}
		s.activeDirs[p.DataDirID] = i
	}
	if e = s.checkState(); e != nil {
		return fail(e)
	}
	return s, nil
}
func safeDir(info os.FileInfo) bool {
	return info != nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 && owned(info, false)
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
	for id := range s.activeDirs {
		s.forgetActive(id)
	}
	s.proof.release()
	var errs []error
	if s.lock != nil {
		errs = append(errs, s.lock.Close())
	}
	if s.data != nil {
		errs = append(errs, s.data.Close())
	}
	if s.root != nil {
		errs = append(errs, s.root.Close())
	}
	if s.parent != nil {
		errs = append(errs, s.parent.Close())
	}
	return errors.Join(errs...)
}

// DataRoot is the canonical configured path, not a capability or a proof
// that it is currently attached. Resolve a revision-specific directory via
// PrepareDataDir, PrepareDataDirs or CheckDataDirIdentity before using it.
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
		if s.state.RetiredDataDirs[id] || s.state.previouslyImportedGroupID(id) || s.state.previouslyImportedProfileID(id) {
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
	if e := s.checkState(); e != nil {
		return nil, e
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
	if e := s.checkState(); e != nil {
		return Group{}, e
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
	if e := s.checkState(); e != nil {
		return Group{}, e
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
	if err := s.commit(next, nil); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
		return Group{}, err
	} else {
		return g, err
	}
}
func (s *Store) UpdateGroup(id string, expected Revision, name string) (Group, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Group{}, e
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
	if err := s.commit(next, nil); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
		return Group{}, err
	} else {
		return g, err
	}
}

// DeleteGroup remains the internal metadata-only operation. Explicit UI
// deletion uses the context-aware variant below.
func (s *Store) DeleteGroup(id string, expected Revision) error {
	return s.DeleteGroupContext(context.Background(), id, expected)
}

// DeleteGroupContext removes exactly one persisted empty group at its current
// revision. Archived profiles still reference their original group and block
// deletion. No cascade, reassign, filesystem directory removal or profile
// mutation is performed. Cancellation is honored before publication, not
// retroactively after a proven visible commit.
func (s *Store) DeleteGroupContext(ctx context.Context, id string, expected Revision) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx == nil || !idPattern.MatchString(id) || !validRevision(expected) {
		return ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	if e := s.checkState(); e != nil {
		return e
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
	return s.commitContext(ctx, next, nil)
}
func (s *Store) ListProfiles() ([]Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return nil, e
	}
	ids := slices.Sorted(maps.Keys(s.state.Profiles))
	result := make([]Profile, 0, len(ids))
	for _, id := range ids {
		result = append(result, s.state.Profiles[id].clone())
	}
	return result, nil
}
func (s *Store) GetProfile(id string) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	return p.clone(), nil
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
	return s.CreateConfiguredProfile(context.Background(), d, InitialProfileSettings{})
}

// CreateProfileWithFingerprint creates a profile together with its initial
// identity. The configuration must already be normalized and valid for the
// draft's kernel family; the store never invents one implicitly.
func (s *Store) CreateProfileWithFingerprint(d ProfileDraft, fingerprint *kernelcfg.Config) (Profile, error) {
	return s.CreateConfiguredProfile(context.Background(), d, InitialProfileSettings{Fingerprint: fingerprint})
}

// InitialProfileSettings holds optional values for a new profile. The service
// verifies proxy and extension references before calling the store.
type InitialProfileSettings struct {
	Fingerprint   *kernelcfg.Config
	Remark        string
	OpenBlankPage bool
	ProxyID       string
	ExtensionIDs  []string
}

// CreateConfiguredProfile publishes the complete profile in one store commit.
func (s *Store) CreateConfiguredProfile(ctx context.Context, d ProfileDraft, settings InitialProfileSettings) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	return s.createProfileLocked(ctx, d, nil, settings)
}

// createProfileLocked shares the existing private, exclusive data directory
// allocation and atomic state proof. Only the trusted reviewed import path
// passes provenance; its immutable receipt and new record publish together.
func (s *Store) createProfileLocked(ctx context.Context, d ProfileDraft, reviewed *ReviewedProfileImport, settings InitialProfileSettings) (Profile, error) {
	if ctx == nil {
		return Profile{}, ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return Profile{}, e
	}
	if e := s.validateDraft(d); e != nil {
		return Profile{}, e
	}
	fingerprint := kernelcfg.CloneConfig(settings.Fingerprint)
	if !validFingerprint(fingerprint, d.Family) {
		return Profile{}, ErrInvalidFingerprint
	}
	if !validRemark(settings.Remark) || (settings.ProxyID != "" && !idPattern.MatchString(settings.ProxyID)) {
		return Profile{}, ErrInvalid
	}
	extras, err := extensionSet(d.Family, settings.ExtensionIDs)
	if err != nil {
		return Profile{}, err
	}
	if len(s.state.Profiles)+len(s.state.RetiredDataDirs) >= maxRows || s.state.PreviewNumberHighWater >= maxRevisions {
		return Profile{}, ErrCapacity
	}
	id, e := s.newID()
	if e != nil {
		return Profile{}, e
	}
	var dataID string
	var reserved bool
	for attempts := 0; attempts < 16; attempts++ {
		dataID, e = s.newID()
		if e != nil {
			return Profile{}, e
		}
		if dataID == id {
			continue
		}
		if e = ctx.Err(); e != nil {
			return Profile{}, e
		}
		e = s.data.Mkdir(dataID, 0700)
		if errors.Is(e, os.ErrExist) {
			continue
		}
		if e != nil {
			return Profile{}, e
		}
		reserved = true
		break
	}
	if !reserved {
		return Profile{}, errors.New("unable to reserve isolated preview data directory")
	}
	info, e := s.visibleDataDirectory(dataID, nil, true)
	if e != nil {
		return Profile{}, e
	}
	pinned, e := s.data.Open(dataID)
	if e != nil {
		return Profile{}, e
	}
	defer pinned.Close()
	st, e := pinned.Stat()
	if e != nil || !privateCandidateDir(st) || !os.SameFile(info, st) {
		return Profile{}, ErrCorrupt
	}
	if e = s.syncDirectory(s.data, "."); e != nil {
		return Profile{}, e
	}
	active, e := s.rememberActive(dataID, info)
	if e != nil {
		return Profile{}, e
	}
	adopted := false
	defer func() {
		if !adopted {
			active.release()
		}
	}()
	next := s.state.copy()
	next.PreviewNumberHighWater++
	p := Profile{
		ID: id, ProfileDraft: d, DataDirID: dataID, Revision: 1,
		PreviewNumber: next.PreviewNumberHighWater, Fingerprint: fingerprint,
		Remark: settings.Remark, OpenBlankPage: BlankPagePreference(settings.OpenBlankPage),
		ProxyID: settings.ProxyID, ExtensionIDs: extras,
	}
	next.Profiles[id] = p
	if reviewed != nil {
		if next.ProfileImports == nil {
			next.ProfileImports = make(profileImportLedger)
		}
		next.ProfileImports[reviewed.SourceKey] = profileImportProofFor(*reviewed, p)
	}
	// An unpublished failure may leave a private empty directory. Never reuse
	// or delete it speculatively; a later allocation uses exclusive mkdir.
	validate := func() error {
		if _, e := s.visibleDataDirectory(dataID, info, true); e != nil {
			return e
		}
		if reviewed != nil {
			// The imported profile must contain no browser or identity data.
			// Reopen the exact owned directory for every proof: a reused
			// directory enumeration offset could overlook inserted entries.
			dir, e := s.data.Open(dataID)
			if e != nil {
				return e
			}
			defer dir.Close()
			st, e := dir.Stat()
			if e != nil || !privateCandidateDir(st) || !os.SameFile(info, st) {
				return ErrCorrupt
			}
			rows, e := dir.ReadDir(1)
			if len(rows) != 0 || !errors.Is(e, io.EOF) {
				return ErrCorrupt
			}
			if _, e = s.visibleDataDirectory(dataID, info, true); e != nil {
				return e
			}
		}
		return nil
	}
	if err := s.commitContext(ctx, next, validate); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
		return Profile{}, err
	} else {
		s.activeDirs[dataID] = active
		adopted = true
		return p.clone(), err
	}
}
func (s *Store) UpdateProfile(id string, expected Revision, d ProfileDraft) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	if p.Archived {
		return Profile{}, ErrProfileArchived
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
	if err := s.commit(next, nil); err != nil && !errors.Is(err, ErrDurabilityUncertain) {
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
	if e := s.checkState(); e != nil {
		return e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return ErrNotFound
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return e
	}
	if p.Archived {
		return ErrProfileArchived
	}
	next := s.state.copy()
	delete(next.Profiles, id)
	next.RetiredDataDirs[p.DataDirID] = true
	e := s.commit(next, nil)
	if e == nil || errors.Is(e, ErrDurabilityUncertain) {
		s.forgetActive(p.DataDirID)
	}
	return e
}

// PrepareDataDir resolves only the persisted, revision-checked data ID. It
// never creates a replacement for a missing directory. Call from trusted
// backend immediately before launch, not as an unrestricted path binding.
func (s *Store) PrepareDataDir(id string, expected Revision) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return "", e
	}
	dir, e := s.prepareDataDir(id, expected, false)
	if e != nil {
		return "", e
	}
	if e = s.checkState(); e != nil {
		return "", e
	}
	return dir, nil
}
func (s *Store) prepareDataDir(id string, expected Revision, allowArchive bool) (string, error) {
	p, ok := s.state.Profiles[id]
	if !ok {
		return "", ErrNotFound
	}
	if p.Revision != expected {
		return "", ErrStale
	}
	if p.Archived && !allowArchive {
		return "", ErrProfileArchived
	}
	if _, e := s.checkActive(p.DataDirID); e != nil {
		return "", e
	}
	return filepath.Join(s.DataRoot(), p.DataDirID), nil
}

// PrepareDataDirs resolves a bounded batch against one verified metadata
// snapshot for recovery inventory. A missing key means that record's revision
// or directory could not be verified; callers must treat it as unknown.
// This is a trusted backend-only API, never a renderer path binding.
func (s *Store) PrepareDataDirs(profiles []Profile) (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(profiles) > maxRows {
		return nil, ErrCapacity
	}
	if e := s.checkState(); e != nil {
		return nil, e
	}
	out := make(map[string]string, len(profiles))
	for _, p := range profiles {
		if dir, e := s.prepareDataDir(p.ID, p.Revision, true); e == nil {
			out[p.ID] = dir
		}
	}
	if e := s.checkState(); e != nil {
		return nil, e
	}
	return out, nil
}

// CheckDataDirIdentity proves that a backend-held source directory is still
// the current visible, revision-specific managed data directory. It is not
// proof of process lease ownership; callers must hold that independently.
func (s *Store) CheckDataDirIdentity(id string, expected Revision, held *os.Root) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return e
	}
	if _, e := s.prepareDataDir(id, expected, false); e != nil {
		return e
	}
	if held == nil {
		return ErrCorrupt
	}
	info, e := held.Stat(".")
	p := s.state.Profiles[id]
	if e != nil || !safeDir(info) || !os.SameFile(s.activeDirs[p.DataDirID].info, info) {
		return ErrCorrupt
	}
	return s.checkState()
}
