package proxies

import (
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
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
	mu                   sync.Mutex
	root, parent         *os.Root
	dir, parentDir, leaf string
	rootID, parentID     os.FileInfo
	storeID              string
	lock                 *os.File
	cipher               cipher.AEAD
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
	return openWithParentSync(dir, key, syncRoot)
}

// syncParent is an internal creation-failure seam; public callers cannot
// replace the directory durability primitive.
func openWithParentSync(dir string, key []byte, syncParent func(*os.Root) error) (*Store, error) {
	c, e := credentialCipher(key)
	if e != nil {
		return nil, e
	}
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
	handedOff := false
	defer func() {
		if !handedOff {
			_ = parent.Close()
		}
	}()
	pinned, e := parent.Stat(".")
	if e != nil || !safeDir(pinned, false) || !os.SameFile(pi, pinned) {
		return nil, ErrInvalid
	}
	visibleParent, e := os.Lstat(parentDir)
	if e != nil || !safeDir(visibleParent, false) || !os.SameFile(pinned, visibleParent) {
		return nil, ErrInvalid
	}
	created := false
	if e = parent.Mkdir(leaf, 0700); e == nil {
		created = true
		if e = syncParent(parent); e != nil {
			return nil, ErrIO
		}
	} else if !errors.Is(e, os.ErrExist) {
		return nil, ErrIO
	}
	info, e := parent.Lstat(leaf)
	if e != nil || !safeDir(info, true) {
		return nil, ErrInvalid
	}
	root, e := parent.OpenRoot(leaf)
	if e != nil {
		return nil, ErrIO
	}
	s := &Store{root: root, parent: parent, dir: dir, parentDir: parentDir, leaf: leaf, rootID: info, parentID: pi, cipher: c, rename: func(r *os.Root, a, b string) error { return r.Rename(a, b) }, sync: syncRoot}
	handedOff = true
	fail := func(err error) (*Store, error) { _ = s.Close(); return nil, classify(err) }
	if e = s.verifyRoot(); e != nil {
		return fail(e)
	}
	empty, e := inspectDir(root)
	if e != nil {
		return fail(e)
	}
	fresh := false
	if empty {
		// An existing empty folder may be from an interrupted first mkdir
		// (including an earlier failed parent sync). Establish the same durability
		// boundary before creating the first lock/state.
		if !created {
			if e = syncParent(parent); e != nil {
				return fail(ErrIO)
			}
		}
		if e = s.verifyRoot(); e != nil {
			return fail(e)
		}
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
		s.storeID, e = randomID()
		if e != nil {
			return fail(e)
		}
		if _, e = s.write(snapshot{Schema: 1, StoreID: s.storeID, Records: []stored{}}, nil); e != nil {
			return fail(e)
		}
	} else {
		p, proof, e := s.read()
		if e != nil {
			return fail(e)
		}
		s.storeID = p.StoreID
		// Never replay an interrupted stage. Only the already-verified main
		// snapshot is authoritative; an aliased/replaced stage is preserved.
		if e = s.removePending(proof); e != nil {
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
func safeDir(i os.FileInfo, private bool) bool {
	return i != nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0 && owned(i, private)
}
func openPrivate(r *os.Root, name string, flags int) (*os.File, error) {
	i, e := r.Lstat(name)
	if e != nil {
		return nil, e
	}
	if !i.Mode().IsRegular() || !owned(i, true) {
		return nil, ErrCorrupt
	}
	f, e := regularOpen(r, name, flags)
	if e != nil {
		return nil, e
	}
	j, e := f.Stat()
	if e != nil || !os.SameFile(i, j) || !j.Mode().IsRegular() || !owned(j, true) || !singleLink(f, j) {
		_ = f.Close()
		return nil, ErrCorrupt
	}
	return f, nil
}
func (s *Store) verifyRoot() error {
	if s.root == nil || s.parent == nil {
		return ErrClosed
	}
	parent, e := s.parent.Stat(".")
	if e != nil || !safeDir(parent, false) || !os.SameFile(parent, s.parentID) {
		return ErrCorrupt
	}
	visibleParent, e := os.Lstat(s.parentDir)
	if e != nil || !safeDir(visibleParent, false) || !os.SameFile(parent, visibleParent) {
		return ErrCorrupt
	}
	held, e := s.root.Stat(".")
	if e != nil || !safeDir(held, true) || !os.SameFile(held, s.rootID) {
		return ErrCorrupt
	}
	child, e := s.parent.Lstat(s.leaf)
	if e != nil || !safeDir(child, true) || !os.SameFile(child, held) {
		return ErrCorrupt
	}
	visible, e := os.Lstat(s.dir)
	if e != nil || !safeDir(visible, true) || !os.SameFile(held, visible) {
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
	if e != nil {
		return ErrCorrupt
	}
	if !visible.Mode().IsRegular() || !os.SameFile(held, visible) || !owned(visible, true) {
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
	if s.parent != nil {
		e = errors.Join(e, s.parent.Close())
	}
	s.root = nil
	s.parent = nil
	s.lock = nil
	s.cipher = nil
	s.rootID = nil
	s.parentID = nil
	s.storeID = ""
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
	p, _, e := s.read()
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
	p, _, e := s.read()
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
	p, proof, e := s.read()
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
	if published, e := s.write(p, &proof); !published {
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
	p, proof, e := s.read()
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
	if published, e := s.write(p, &proof); !published {
		// A displaced or changed primary is no longer a verified authoritative
		// view. Do not return the stale read as if it were current metadata.
		if errors.Is(e, ErrCorrupt) || errors.Is(e, ErrClosed) {
			return View{}, e
		}
		return old.view(), e
	} else {
		return next.view(), e
	}
}

// Delete removes a proxy record after verifying its expected revision.
func (s *Store) Delete(id string, expected uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idRE.MatchString(id) || expected < 1 || expected > maxRevision {
		return ErrInvalid
	}
	p, proof, e := s.read()
	if e != nil {
		return e
	}
	i, found := p.find(id)
	if !found {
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

// LaunchEndpoint is everything the trusted launch path needs to route a
// browser through a stored proxy. It is only ever handed to the in-process
// proxy bridge; it is never serialized to the renderer.
type LaunchEndpoint struct {
	Protocol Protocol
	Host     string
	Port     int
	Username string
	Password string
}

// LaunchEndpoint returns the endpoint and, when present, the decrypted
// credentials of one record. This is the single read path for credentials and
// exists for the backend's loopback proxy bridge; nothing else may call it.
func (s *Store) LaunchEndpoint(id string) (LaunchEndpoint, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !idRE.MatchString(id) {
		return LaunchEndpoint{}, ErrInvalid
	}
	p, _, e := s.read()
	if e != nil {
		return LaunchEndpoint{}, e
	}
	i, found := p.find(id)
	if !found {
		return LaunchEndpoint{}, ErrNotFound
	}
	r := p.Records[i]
	out := LaunchEndpoint{Protocol: r.Protocol, Host: r.Host, Port: r.Port}
	if len(r.Sealed) > 0 {
		if s.cipher == nil {
			return LaunchEndpoint{}, ErrKeyRequired
		}
		body, e := s.cipher.Open(nil, nil, r.Sealed, aad(s.storeID, r.ID, r.Draft))
		if e != nil {
			return LaunchEndpoint{}, ErrCorrupt
		}
		var pair credentialPair
		e = json.Unmarshal(body, &pair)
		clear(body)
		if e != nil || !credentialsValid(r.Protocol, SetAuth(pair.Username, pair.Password)) {
			return LaunchEndpoint{}, ErrCorrupt
		}
		out.Username, out.Password = pair.Username, pair.Password
	}
	return out, nil
}
