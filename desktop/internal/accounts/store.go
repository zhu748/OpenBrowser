package accounts

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	stateName = "preview-accounts-v1.json"
	lockName  = "preview-accounts-v1.lock"
	stageName = "preview-accounts-v1.pending"
)

type Store struct {
	mu      sync.Mutex
	root    *os.Root
	dir     string
	rootID  os.FileInfo
	lock    *os.File
	storeID string
	// Internal test seams: neither paths nor file writes are exposed.
	rename func(*os.Root, string, string) error
	sync   func(*os.Root) error
}

// Open requires an absolute dedicated catalog folder under an existing local,
// trusted preview parent. It never initializes unidentified nonempty roots,
// legacy files, symlinks, or catalogs with unavailable/corrupt state.
func Open(dir string) (*Store, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || filepath.Dir(dir) == dir {
		return nil, ErrInvalid
	}
	parentDir, leaf := filepath.Dir(dir), filepath.Base(dir)
	pi, e := os.Lstat(parentDir)
	if e != nil || !safeDir(pi, false) {
		return nil, ErrInvalid
	}
	parent, e := os.OpenRoot(parentDir)
	if e != nil {
		return nil, ErrIO
	}
	defer parent.Close()
	held, e := parent.Stat(".")
	if e != nil || !safeDir(held, false) || !os.SameFile(pi, held) {
		return nil, ErrInvalid
	}
	if e = parent.Mkdir(leaf, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return nil, ErrIO
	} else if e == nil {
		// Persist a newly created catalog directory entry before writing
		// metadata into it (where the host supports directory sync).
		if e = syncRoot(parent); e != nil {
			return nil, ErrIO
		}
	}
	i, e := parent.Lstat(leaf)
	if e != nil || !safeDir(i, true) {
		return nil, ErrInvalid
	}
	root, e := parent.OpenRoot(leaf)
	if e != nil {
		return nil, ErrIO
	}
	s := &Store{root: root, dir: dir, rootID: i, rename: func(r *os.Root, a, b string) error { return r.Rename(a, b) }, sync: syncRoot}
	fail := func(e error) (*Store, error) { _ = s.Close(); return nil, classify(e) }
	if e = s.verifyRoot(); e != nil {
		return fail(e)
	}
	empty, e := inspectDir(root)
	if e != nil {
		return fail(e)
	}
	fresh := false
	if empty {
		s.lock, e = root.OpenFile(lockName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if e == nil {
			fresh = true
		} else if !errors.Is(e, os.ErrExist) {
			return fail(e)
		}
	}
	if !fresh {
		e = retrySharing(func() error { s.lock, e = openPrivate(root, lockName, os.O_RDWR); return e })
		if e != nil {
			return fail(ErrCorrupt)
		}
	}
	if e = lockFile(s.lock, fresh); e != nil {
		return fail(e)
	}
	if _, e = inspectDir(root); e != nil {
		return fail(e)
	}
	if e = s.verifyLock(); e != nil {
		return fail(e)
	}
	if fresh {
		for _, name := range []string{stateName, stageName} {
			if _, e = root.Lstat(name); !errors.Is(e, os.ErrNotExist) {
				return fail(ErrCorrupt)
			}
		}
		s.storeID, e = randomID()
		if e != nil {
			return fail(e)
		}
		if _, e = s.write(snapshot{Schema: schemaVersion, StoreID: s.storeID, Records: []Account{}}, nil); e != nil {
			return fail(e)
		}
	} else {
		p, _, e := s.read()
		if e != nil {
			return fail(e)
		}
		s.storeID = p.StoreID
		// After a process interruption, an independently valid main state
		// remains authoritative. Never replay a pending staging file.
		if e = s.removePending(); e != nil {
			return fail(e)
		}
	}
	return s, nil
}

func inspectDir(r *os.Root) (bool, error) {
	f, e := r.Open(".")
	if e != nil {
		return false, ErrIO
	}
	defer f.Close()
	names, e := f.Readdirnames(4)
	if e != nil && !errors.Is(e, io.EOF) {
		return false, ErrIO
	}
	for _, name := range names {
		if name != stateName && name != lockName && name != stageName {
			return false, ErrCorrupt
		}
	}
	return len(names) == 0, nil
}
func (s *Store) verifyRoot() error {
	if s.root == nil {
		return ErrClosed
	}
	i, e := s.root.Stat(".")
	if e != nil || !safeDir(i, true) || !os.SameFile(i, s.rootID) {
		return ErrCorrupt
	}
	visible, e := os.Lstat(s.dir)
	if e != nil || !safeDir(visible, true) || !os.SameFile(visible, i) {
		return ErrCorrupt
	}
	return nil
}
func (s *Store) verifyLock() error {
	if e := s.verifyRoot(); e != nil {
		return e
	}
	if s.lock == nil {
		return ErrCorrupt
	}
	held, e := s.lock.Stat()
	if e != nil || !held.Mode().IsRegular() || !owned(held, true) || !singleLink(s.lock, held) {
		return ErrCorrupt
	}
	visible, e := s.root.Lstat(lockName)
	if e != nil || !visible.Mode().IsRegular() || !owned(visible, true) || !os.SameFile(held, visible) {
		return ErrCorrupt
	}
	return nil
}
func randomID() (string, error) {
	var b [16]byte
	if _, e := rand.Read(b[:]); e != nil {
		return "", ErrIO
	}
	return hex.EncodeToString(b[:]), nil
}
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil {
		return nil
	}
	var e error
	if s.lock != nil {
		e = s.lock.Close()
	}
	e = errors.Join(e, s.root.Close())
	s.lock = nil
	s.root = nil
	return classify(e)
}
func (s *Store) read() (snapshot, stateProof, error) {
	if e := s.verifyLock(); e != nil {
		return snapshot{}, stateProof{}, e
	}
	if _, e := inspectDir(s.root); e != nil {
		return snapshot{}, stateProof{}, e
	}
	var p snapshot
	var proof stateProof
	e := retrySharing(func() error { var e error; p, proof, e = readStateFile(s.root); return e })
	if errors.Is(e, os.ErrNotExist) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	if e != nil {
		return snapshot{}, stateProof{}, classify(e)
	}
	if s.storeID != "" && s.storeID != p.StoreID {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	return p, proof, nil
}

func (s *Store) removePending() error {
	e := retrySharing(func() error {
		if e := s.verifyLock(); e != nil {
			return e
		}
		f, e := openPrivate(s.root, stageName, os.O_RDONLY)
		if errors.Is(e, os.ErrNotExist) {
			return nil
		}
		if e != nil {
			return e
		}
		i, e := f.Stat()
		if e != nil {
			f.Close()
			return e
		}
		if e = f.Close(); e != nil {
			return e
		}
		return s.removeStageIfMatching(i)
	})
	if e != nil {
		return ErrCorrupt
	}
	return nil
}
func (s *Store) removeStageIfMatching(identity os.FileInfo) error {
	if identity == nil {
		return ErrCorrupt
	}
	i, e := s.root.Lstat(stageName)
	if errors.Is(e, os.ErrNotExist) {
		return nil
	}
	if e != nil || !os.SameFile(i, identity) || !i.Mode().IsRegular() || !owned(i, true) {
		return ErrCorrupt
	}
	f, e := openPrivate(s.root, stageName, os.O_RDONLY)
	if e != nil {
		return e
	}
	j, e := f.Stat()
	closeErr := f.Close()
	if e != nil || closeErr != nil || !os.SameFile(identity, j) {
		return ErrCorrupt
	}
	return s.root.Remove(stageName)
}

// All mutations publish one full validated metadata snapshot. The expected
// file identity and content hash are rechecked just before replacement (on
// every precise Windows sharing retry). Cooperative processes hold the same
// OS lock; arbitrary external tampering is not authorized.
func (s *Store) write(p snapshot, prior *stateProof) (bool, error) {
	if !p.valid() || p.StoreID != s.storeID {
		return false, ErrCorrupt
	}
	if e := s.verifyLock(); e != nil {
		return false, e
	}
	b, e := json.Marshal(p)
	if e != nil {
		return false, ErrIO
	}
	if len(b) > maxStateBytes {
		return false, ErrCapacity
	}
	f, e := s.root.OpenFile(stageName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return false, classify(e)
	}
	i, e := f.Stat()
	if e != nil || !i.Mode().IsRegular() || !owned(i, true) || !singleLink(f, i) {
		f.Close()
		return false, ErrCorrupt
	}
	defer func() { _ = s.removeStageIfMatching(i) }()
	n, we := f.Write(b)
	if we == nil && n != len(b) {
		we = io.ErrShortWrite
	}
	var se error
	if we == nil {
		se = f.Sync()
	}
	if e = errors.Join(we, se, f.Close()); e != nil {
		return false, ErrIO
	}
	e = retrySharing(func() error {
		if e := s.verifyLock(); e != nil {
			return e
		}
		if _, e := inspectDir(s.root); e != nil {
			return e
		}
		if e := s.verifyStage(i, b); e != nil {
			return e
		}
		if prior == nil {
			if _, e = s.root.Lstat(stateName); !errors.Is(e, os.ErrNotExist) {
				return ErrCorrupt
			}
		} else {
			_, actual, e := readStateFile(s.root)
			if e != nil {
				return e
			}
			if !os.SameFile(prior.info, actual.info) || prior.digest != actual.digest {
				return ErrCorrupt
			}
		}
		// Check again after reading the potentially large prior snapshot.
		if e := s.verifyStage(i, b); e != nil {
			return e
		}
		if e := s.verifyLock(); e != nil {
			return e
		}
		return s.rename(s.root, stageName, stateName)
	})
	if e != nil {
		return false, classify(e)
	}
	if e = s.sync(s.root); e != nil {
		return true, ErrDurabilityUncertain
	}
	return true, nil
}

func (s *Store) verifyStage(identity os.FileInfo, want []byte) error {
	f, e := openPrivate(s.root, stageName, os.O_RDONLY)
	if e != nil {
		return e
	}
	defer f.Close()
	i, e := f.Stat()
	if e != nil || !os.SameFile(identity, i) || i.Size() != int64(len(want)) {
		return ErrCorrupt
	}
	actual, e := io.ReadAll(io.LimitReader(f, int64(len(want))+1))
	if e != nil || !bytes.Equal(want, actual) {
		return ErrCorrupt
	}
	after, e := f.Stat()
	if e != nil || !os.SameFile(i, after) || i.Size() != after.Size() || !i.ModTime().Equal(after.ModTime()) {
		return ErrCorrupt
	}
	visible, e := s.root.Lstat(stageName)
	if e != nil || !os.SameFile(after, visible) || visible.Size() != after.Size() || !visible.ModTime().Equal(after.ModTime()) || !owned(visible, true) || !singleLink(f, after) {
		return ErrCorrupt
	}
	return nil
}

func (s *Store) List() ([]Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, _, e := s.read()
	if e != nil {
		return nil, e
	}
	return append(make([]Account, 0, len(p.Records)), p.Records...), nil
}
func (s *Store) Get(id string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idPattern.MatchString(id) {
		return Account{}, ErrInvalid
	}
	p, _, e := s.read()
	if e != nil {
		return Account{}, e
	}
	i, ok := p.find(id)
	if !ok {
		return Account{}, ErrNotFound
	}
	return p.Records[i], nil
}

// Create stores local display metadata only. A published record returned
// alongside ErrDurabilityUncertain must be read back, not blindly recreated.
func (s *Store) Create(d AccountDraft) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !validDraft(d) {
		return Account{}, ErrInvalid
	}
	p, proof, e := s.read()
	if e != nil {
		return Account{}, e
	}
	if len(p.Records) >= maxRecords {
		return Account{}, ErrCapacity
	}
	var id string
	for n := 0; n < 16; n++ {
		id, e = randomID()
		if e != nil {
			return Account{}, e
		}
		if _, ok := p.find(id); !ok {
			break
		}
		id = ""
	}
	if id == "" {
		return Account{}, ErrIO
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	a := Account{ID: id, AccountDraft: d, Revision: 1, CreatedAt: now, UpdatedAt: now}
	p.Records = append(p.Records, a)
	if published, e := s.write(p, &proof); !published {
		return Account{}, e
	} else {
		return a, e
	}
}
func (s *Store) Update(id string, expected uint64, d AccountDraft) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idPattern.MatchString(id) || expected < 1 || expected > maxRevision || !validDraft(d) {
		return Account{}, ErrInvalid
	}
	p, proof, e := s.read()
	if e != nil {
		return Account{}, e
	}
	i, ok := p.find(id)
	if !ok {
		return Account{}, ErrNotFound
	}
	a := p.Records[i]
	if a.Revision != expected {
		return a, ErrStale
	}
	if a.AccountDraft == d {
		return a, nil
	}
	if a.Revision == maxRevision {
		return Account{}, ErrCapacity
	}
	a.AccountDraft = d
	a.Revision++
	now := time.Now().UTC()
	old, _ := timestamp(a.UpdatedAt)
	if now.Before(old) {
		now = old
	}
	a.UpdatedAt = now.Format(time.RFC3339Nano)
	p.Records[i] = a
	if published, e := s.write(p, &proof); !published {
		return Account{}, e
	} else {
		return a, e
	}
}

// Delete removes a local account metadata record after verifying its revision.
func (s *Store) Delete(id string, expected uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idPattern.MatchString(id) || expected < 1 || expected > maxRevision {
		return ErrInvalid
	}
	p, proof, e := s.read()
	if e != nil {
		return e
	}
	i, ok := p.find(id)
	if !ok {
		return ErrNotFound
	}
	if p.Records[i].Revision != expected {
		return ErrStale
	}
	p.Records = append(p.Records[:i], p.Records[i+1:]...)
	if published, e := s.write(p, &proof); !published {
		return e
	} else {
		return e
	}
}
