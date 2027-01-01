package templates

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	stateName = "preview-templates-v1.json"
	lockName  = "preview-templates-v1.lock"
	stageName = "preview-templates-v1.pending"
)

type Store struct {
	mu     sync.Mutex
	root   *os.Root
	dir    string
	rootID os.FileInfo
	lock   *os.File
	// Testable publication seams. Neither is exposed to the caller.
	rename func(*os.Root, string, string) error
	sync   func(*os.Root) error
}

// Open requires a dedicated clean absolute child of an existing trusted
// per-user preview directory. Nothing is discovered or migrated implicitly.
func Open(dir string) (*Store, error) {
	var e error
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || filepath.Dir(dir) == dir {
		return nil, ErrInvalid
	}
	parentDir, leaf := filepath.Dir(dir), filepath.Base(dir)
	pi, e := os.Lstat(parentDir)
	if e != nil || !trustedParent(pi) {
		return nil, ErrInvalid
	}
	parent, e := os.OpenRoot(parentDir)
	if e != nil {
		return nil, ErrIO
	}
	defer parent.Close()
	pinned, e := parent.Stat(".")
	if e != nil || !os.SameFile(pi, pinned) || !trustedParent(pinned) {
		return nil, ErrInvalid
	}
	if e = parent.Mkdir(leaf, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return nil, ErrIO
	} else if e == nil {
		// Persist the newly created catalog entry before publishing metadata.
		if e = syncRoot(parent); e != nil {
			return nil, ErrIO
		}
	}
	info, e := parent.Lstat(leaf)
	if e != nil || !info.IsDir() || !privateOwner(info) {
		return nil, ErrInvalid
	}
	root, e := parent.OpenRoot(leaf)
	if e != nil {
		return nil, ErrIO
	}
	s := &Store{root: root, dir: dir, rootID: info, rename: func(r *os.Root, a, b string) error { return r.Rename(a, b) }, sync: syncRoot}
	fail := func(err error) (*Store, error) { _ = s.Close(); return nil, err }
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
			return fail(ErrIO)
		}
	}
	if !fresh {
		e = retrySharing(func() error { s.lock, e = openPrivate(root, lockName, os.O_RDWR); return e })
		if e != nil {
			return fail(ErrCorrupt)
		}
	}
	if e = lockFile(s.lock, fresh); e != nil {
		if errors.Is(e, ErrLocked) {
			return fail(ErrLocked)
		}
		return fail(ErrIO)
	}
	if _, e = inspectDir(root); e != nil {
		return fail(e)
	}
	if e = s.verifyLock(); e != nil {
		return fail(e)
	}
	if fresh {
		// An incomplete first start is never replayed over another file.
		for _, name := range []string{stateName, stageName} {
			if _, e = root.Lstat(name); e == nil {
				return fail(ErrCorrupt)
			} else if !errors.Is(e, os.ErrNotExist) {
				return fail(ErrIO)
			}
		}
		_, e = s.write(snapshot{Schema: 1, Records: []Record{}}, nil)
		if e != nil {
			return fail(e)
		}
	} else {
		if _, _, e = s.read(); e != nil {
			return fail(e)
		}
		// Valid main snapshot is authoritative; never replay interrupted staging.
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
	for _, n := range names {
		if n != lockName && n != stateName && n != stageName {
			return false, ErrCorrupt
		}
	}
	return len(names) == 0, nil
}
func openPrivate(r *os.Root, name string, flags int) (*os.File, error) {
	i, e := r.Lstat(name)
	if e != nil {
		return nil, e
	}
	if !i.Mode().IsRegular() || !privateOwner(i) {
		return nil, ErrCorrupt
	}
	f, e := regularOpen(r, name, flags)
	if e != nil {
		return nil, e
	}
	j, e := f.Stat()
	if e != nil || !os.SameFile(i, j) || !j.Mode().IsRegular() || !privateOwner(j) || !singleLink(f, j) {
		_ = f.Close()
		return nil, ErrCorrupt
	}
	return f, nil
}
func (s *Store) verifyRoot() error {
	if s.root == nil {
		return ErrClosed
	}
	held, e := s.root.Stat(".")
	if e != nil || !held.IsDir() || !privateOwner(held) || !os.SameFile(held, s.rootID) {
		return ErrCorrupt
	}
	visible, e := os.Lstat(s.dir)
	if e != nil || !visible.IsDir() || !privateOwner(visible) || !os.SameFile(held, visible) {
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
	if e != nil || !held.Mode().IsRegular() || !privateOwner(held) || !singleLink(s.lock, held) {
		return ErrCorrupt
	}
	visible, e := s.root.Lstat(lockName)
	if e != nil || !visible.Mode().IsRegular() || !privateOwner(visible) || !os.SameFile(held, visible) {
		return ErrCorrupt
	}
	return nil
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
		closeErr := f.Close()
		if e != nil || closeErr != nil {
			return ErrCorrupt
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
	if e != nil || !i.Mode().IsRegular() || !privateOwner(i) || !os.SameFile(i, identity) {
		return ErrCorrupt
	}
	f, e := openPrivate(s.root, stageName, os.O_RDONLY)
	if e != nil {
		return e
	}
	j, e := f.Stat()
	closeErr := f.Close()
	if e != nil || closeErr != nil || !os.SameFile(j, identity) {
		return ErrCorrupt
	}
	return s.root.Remove(stageName)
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
	s.root = nil
	s.lock = nil
	if e != nil {
		return ErrIO
	}
	return nil
}

// Get and List return value-only metadata. A caller cannot mutate a catalog
// by modifying a returned Record.
func (s *Store) Get(id string) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idRE.MatchString(id) {
		return Record{}, ErrInvalid
	}
	p, _, e := s.read()
	if e != nil {
		return Record{}, e
	}
	i, found := p.find(id)
	if !found {
		return Record{}, ErrNotFound
	}
	return p.Records[i], nil
}
func (s *Store) List() ([]Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, _, e := s.read()
	if e != nil {
		return nil, e
	}
	return slices.Clone(p.Records), nil
}

// Create stores an inert draft. It neither verifies installation nor applies
// or starts anything. A returned record with ErrDurability is already published.
func (s *Store) Create(d Draft) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, proof, e := s.read()
	if e != nil {
		return Record{}, e
	}
	d, e = normalize(d)
	if e != nil {
		return Record{}, e
	}
	if len(p.Records) >= maxRecords {
		return Record{}, ErrCapacity
	}
	var id string
	for range 8 {
		id, e = randomID()
		if e != nil {
			return Record{}, e
		}
		if _, found := p.find(id); !found {
			break
		}
		id = ""
	}
	if id == "" {
		return Record{}, ErrIO
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	r := Record{ID: id, Draft: d, Revision: 1, CreatedAt: now, UpdatedAt: now}
	i, _ := p.find(id)
	p.Records = slices.Insert(p.Records, i, r)
	if published, e := s.write(p, &proof); !published {
		return Record{}, e
	} else {
		return r, e
	}
}

// Update is a full explicit draft replacement with optimistic revision.
// A different family requires a new record. A same-family target change
// changes only this inert template, never an existing browser/profile.
func (s *Store) Update(id string, expected uint64, d Draft) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idRE.MatchString(id) || expected < 1 || expected > maxRevision {
		return Record{}, ErrInvalid
	}
	p, proof, e := s.read()
	if e != nil {
		return Record{}, e
	}
	i, found := p.find(id)
	if !found {
		return Record{}, ErrNotFound
	}
	old := p.Records[i]
	if old.Revision != expected {
		return old, ErrStale
	}
	d, e = normalize(d)
	if e != nil {
		return old, e
	}
	if old.Family != d.Family {
		return old, ErrFamilyChange
	}
	if old.Draft == d {
		return old, nil
	}
	if old.Revision == maxRevision {
		return old, ErrCapacity
	}
	next := old
	next.Draft = d
	next.Revision++
	now := time.Now().UTC()
	previous, _ := time.Parse(time.RFC3339Nano, old.UpdatedAt)
	if now.Before(previous) {
		now = previous
	}
	next.UpdatedAt = now.Format(time.RFC3339Nano)
	p.Records[i] = next
	if published, e := s.write(p, &proof); !published {
		return old, e
	} else {
		return next, e
	}
}

// DeleteContext removes only the exact current manually created reference.
// The existing catalog lock serializes read, optimistic check, publication and
// full-snapshot readback. No external paths, profiles or installations are
// consulted or changed. A missing ID is not a successful repeat.
func (s *Store) DeleteContext(ctx context.Context, id string, expected uint64, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx == nil || !idRE.MatchString(id) || expected < 1 || expected > maxRevision ||
		!validText(name, 120, false) || strings.TrimSpace(name) != name {
		return ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	p, proof, e := s.read()
	if e != nil {
		return e
	}
	i, found := p.find(id)
	if !found {
		return ErrNotFound
	}
	if p.Records[i].Revision != expected || p.Records[i].Name != name {
		return ErrStale
	}
	p.Records = slices.Delete(p.Records, i, i+1)
	if e := ctx.Err(); e != nil {
		return e
	}
	published, writeErr := s.write(p, &proof)
	actual, actualProof, readErr := s.read()
	if readErr != nil {
		return ErrPublicationUnconfirmed
	}
	if !published {
		// Only claim a nonpublication error when the original state is
		// demonstrably unchanged. Never retry a possibly published deletion.
		if os.SameFile(proof.info, actualProof.info) && proof.digest == actualProof.digest {
			return writeErr
		}
		return ErrPublicationUnconfirmed
	}
	if actual.Schema != p.Schema || !slices.Equal(actual.Records, p.Records) {
		return ErrPublicationUnconfirmed
	}
	// Windows has no portable directory sync; visibility is independently
	// proven above, not crash persistence. Do not claim full durability.
	if writeErr != nil || runtime.GOOS == "windows" {
		return ErrDurability
	}
	return nil
}
