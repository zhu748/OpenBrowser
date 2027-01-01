package proxies

import (
	"crypto/cipher"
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
	stateName = "preview-proxies-v1.json"
	lockName  = "preview-proxies-v1.lock"
	stageName = "preview-proxies-v1.pending"
)

type Store struct {
	mu     sync.Mutex
	root   *os.Root
	lock   *os.File
	cipher cipher.AEAD
	// Testable publication seams. Neither is exposed to the caller.
	rename func(*os.Root, string, string) error
	sync   func(*os.Root) error
}

// Open requires a clean absolute dedicated folder under an already-created
// trusted preview parent. A nil key opens metadata-only catalogs; opening any
// catalog containing sealed credentials requires the exact injected key. It
// never imports credentials, derives a fallback key, or touches an unidentified
// legacy folder. The key is not persisted or returned.
func Open(dir string, key []byte) (*Store, error) {
	c, e := credentialCipher(key)
	if e != nil {
		return nil, e
	}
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
	s := &Store{root: root, cipher: c, rename: func(r *os.Root, a, b string) error { return r.Rename(a, b) }, sync: syncRoot}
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
		newID, e := randomID()
		if e != nil {
			return fail(e)
		}
		_, e = s.write(snapshot{Schema: 1, StoreID: newID, Records: []stored{}})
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
	s.cipher = nil
	if e != nil {
		return ErrIO
	}
	return nil
}

// Get returns a new redacted value, never the stored record.
func (s *Store) Get(id string) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idRE.MatchString(id) {
		return View{}, ErrInvalid
	}
	p, e := s.read()
	if e != nil {
		return View{}, e
	}
	i, found := p.find(id)
	if !found {
		return View{}, ErrNotFound
	}
	return p.Records[i].view(), nil
}
func (s *Store) List() ([]View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, e := s.read()
	if e != nil {
		return nil, e
	}
	out := make([]View, 0, len(p.Records))
	for _, r := range p.Records {
		out = append(out, r.view())
	}
	return out, nil
}

// Create publishes one new explicit local record. The generated ID and
// revision are authoritative if ErrDurability is returned; never retry then.
func (s *Store) Create(d Draft, a AuthChange) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, e := s.read()
	if e != nil {
		return View{}, e
	}
	d, e = normalize(d)
	if e != nil || !credentialsValid(d.Protocol, a) {
		return View{}, ErrInvalid
	}
	if len(p.Records) >= maxRecords {
		return View{}, ErrCapacity
	}
	var id string
	for range 8 {
		id, e = randomID()
		if e != nil {
			return View{}, e
		}
		if _, found := p.find(id); !found {
			break
		}
		id = ""
	}
	if id == "" {
		return View{}, ErrIO
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	r := stored{ID: id, Draft: d, Revision: 1, CreatedAt: now, UpdatedAt: now}
	if a.mode == replace {
		r.Sealed, e = seal(s.cipher, p.StoreID, id, d, a)
		if e != nil {
			return View{}, e
		}
	}
	i, _ := p.find(id)
	p.Records = slices.Insert(p.Records, i, r)
	if published, e := s.write(p); !published {
		return View{}, e
	} else {
		return r.view(), e
	}
}

// Update uses a full metadata draft and optimistic revision. Stale or failed
// updates return the current authoritative redacted record (when available).
// If authenticated and the endpoint changes, retaining old auth is forbidden.
func (s *Store) Update(id string, expected uint64, d Draft, a AuthChange) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idRE.MatchString(id) || expected < 1 || expected > maxRevision {
		return View{}, ErrInvalid
	}
	p, e := s.read()
	if e != nil {
		return View{}, e
	}
	i, found := p.find(id)
	if !found {
		return View{}, ErrNotFound
	}
	old := p.Records[i]
	if old.Revision != expected {
		return old.view(), ErrStale
	}
	d, e = normalize(d)
	if e != nil || !credentialsValid(d.Protocol, a) {
		return old.view(), ErrInvalid
	}
	if len(old.Sealed) > 0 && a.mode == retain && !sameEndpoint(old.Draft, d) {
		return old.view(), ErrAuthAction
	}
	if old.Draft == d && (a.mode == retain || (a.mode == remove && len(old.Sealed) == 0)) {
		return old.view(), nil
	}
	if old.Revision == maxRevision {
		return old.view(), ErrCapacity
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
	switch a.mode {
	case remove:
		next.Sealed = nil
	case replace:
		next.Sealed, e = seal(s.cipher, p.StoreID, id, d, a)
		if e != nil {
			return old.view(), e
		}
	}
	p.Records[i] = next
	if published, e := s.write(p); !published {
		return old.view(), e
	} else {
		return next.view(), e
	}
}
