package templates

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const (
	stateName = "preview-templates-v1.json"
	lockName  = "preview-templates-v1.lock"
	stageName = "preview-templates-v1.pending"
)

type Store struct {
	mu   sync.Mutex
	root *os.Root
	lock *os.File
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
	if e != nil || !pi.IsDir() {
		return nil, ErrInvalid
	}
	parent, e := os.OpenRoot(parentDir)
	if e != nil {
		return nil, ErrIO
	}
	defer parent.Close()
	pinned, e := parent.Stat(".")
	if e != nil || !os.SameFile(pi, pinned) {
		return nil, ErrInvalid
	}
	if e = parent.Mkdir(leaf, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return nil, ErrIO
	}
	info, e := parent.Lstat(leaf)
	if e != nil || !info.IsDir() || !privateOwner(info) {
		return nil, ErrInvalid
	}
	root, e := parent.OpenRoot(leaf)
	if e != nil {
		return nil, ErrIO
	}
	s := &Store{root: root, rename: func(r *os.Root, a, b string) error { return r.Rename(a, b) }, sync: syncRoot}
	fail := func(err error) (*Store, error) { _ = s.Close(); return nil, err }
	id, e := root.Stat(".")
	if e != nil || !os.SameFile(info, id) || !privateOwner(id) {
		return fail(ErrInvalid)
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
		s.lock, e = openPrivate(root, lockName, os.O_RDWR)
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
		_, e = s.write(snapshot{Schema: 1, Records: []Record{}})
		if e != nil {
			return fail(e)
		}
	} else {
		if _, e = s.read(); e != nil {
			return fail(e)
		}
		// Valid main snapshot is authoritative; no automatic recovery from an
		// interrupted stage. Remove only a verified private regular stage.
		f, e := openPrivate(root, stageName, os.O_RDONLY)
		if e == nil {
			if e = f.Close(); e != nil {
				return fail(ErrIO)
			}
			if e = root.Remove(stageName); e != nil {
				return fail(ErrIO)
			}
		} else if !errors.Is(e, os.ErrNotExist) {
			return fail(ErrCorrupt)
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
	f, e := r.OpenFile(name, flags, 0)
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
func (s *Store) verifyLock() error {
	held, e := s.lock.Stat()
	if e != nil {
		return ErrIO
	}
	visible, e := s.root.Lstat(lockName)
	if e != nil {
		return ErrCorrupt
	}
	if !visible.Mode().IsRegular() || !os.SameFile(held, visible) || !privateOwner(held) || !singleLink(s.lock, held) {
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
	p, e := s.read()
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
	p, e := s.read()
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
	p, e := s.read()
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
	if published, e := s.write(p); !published {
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
	p, e := s.read()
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
	if published, e := s.write(p); !published {
		return old, e
	} else {
		return next, e
	}
}
