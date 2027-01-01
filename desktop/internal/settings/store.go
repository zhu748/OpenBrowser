// Package settings owns appearance and language preferences for the migration
// preview. It never discovers, imports or modifies an Electron profile.
package settings

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
)

const (
	stateName   = "preview-settings-v1.json"
	lockName    = "preview-settings-v1.lock"
	stageName   = "preview-settings-v1.pending"
	maxRevision = 1<<53 - 1 // exact when crossing the JavaScript bridge
)

var (
	ErrInvalid                = errors.New("invalid preview settings")
	ErrConflict               = errors.New("stale settings revision")
	ErrCorrupt                = errors.New("unrecognized or damaged preview settings")
	ErrBusy                   = errors.New("preview settings are open elsewhere")
	ErrDurability             = errors.New("settings published, durability uncertain")
	ErrPublicationUnconfirmed = errors.New("settings publication could not be confirmed; reconcile before retrying")
)

// Preferences contains user choices, not a resolved color scheme or language.
type Preferences struct {
	Theme    string `json:"theme"`
	Locale   string `json:"locale"`
	Revision uint64 `json:"revision"`
}

func (p Preferences) valid() bool {
	return (p.Theme == "light" || p.Theme == "dark" || p.Theme == "system") &&
		(p.Locale == "system" || p.Locale == "zh-CN" || p.Locale == "en" || p.Locale == "ru") &&
		p.Revision > 0 && p.Revision <= maxRevision
}

type Store struct {
	mu                   sync.Mutex
	root, parent         *os.Root
	dir, parentDir, leaf string
	rootID, parentID     os.FileInfo
	lock                 *os.File
	invalid              bool
	rename               func(*os.Root, string, string) error
	sync                 func(*os.Root) error
	beforePublish        func(*Store) error // internal fault injection only
	beforeDiscard        func(*Store) error // internal fault injection only
}

// Open accepts an absolute, dedicated directory within a trusted app-owned
// preview parent. It creates only the final component; no implicit migration.
// A cooperating process must hold the exclusive OS lock for all reads/writes.
func Open(dir string) (*Store, error) {
	return openWithHooks(dir, syncRoot, nil)
}
func openWithHooks(dir string, syncParent func(*os.Root) error, beforeDiscard func(*Store) error) (*Store, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || filepath.Dir(dir) == dir {
		return nil, ErrInvalid
	}
	parentDir, leaf := filepath.Dir(dir), filepath.Base(dir)
	pi, e := os.Lstat(parentDir)
	if e != nil {
		return nil, e
	}
	if !safeDirectory(pi, false) {
		return nil, ErrInvalid
	}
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
	pinned, e := parent.Stat(".")
	if e != nil {
		return nil, e
	}
	if !safeDirectory(pinned, false) || !os.SameFile(pi, pinned) {
		return nil, ErrInvalid
	}
	visible, e := os.Lstat(parentDir)
	if e != nil {
		return nil, e
	}
	if !safeDirectory(visible, false) || !os.SameFile(pinned, visible) {
		return nil, ErrInvalid
	}
	created := false
	if e = parent.Mkdir(leaf, 0700); e == nil {
		created = true
		// Persist the new leaf entry before the first lock or snapshot.
		if e = syncParent(parent); e != nil {
			return nil, e
		}
	} else if !errors.Is(e, os.ErrExist) {
		return nil, e
	}
	info, e := parent.Lstat(leaf)
	if e != nil {
		return nil, e
	}
	if !safeDirectory(info, true) {
		return nil, ErrInvalid
	}
	r, e := parent.OpenRoot(leaf)
	if e != nil {
		return nil, e
	}
	s := &Store{root: r, parent: parent, dir: dir, parentDir: parentDir, leaf: leaf, rootID: info, parentID: pinned,
		rename: func(r *os.Root, a, b string) error { return r.Rename(a, b) },
		sync:   syncRoot, beforeDiscard: beforeDiscard}
	handedOff = true
	fail := func(e error) (*Store, error) { _ = s.Close(); return nil, e }
	if e = s.verifyRoot(); e != nil {
		return fail(e)
	}
	empty, e := inspectDir(r)
	if e != nil {
		return fail(e)
	}
	fresh := false
	if empty {
		// An empty existing leaf can be from an earlier failed parent flush.
		if !created {
			if e = syncParent(parent); e != nil {
				return fail(e)
			}
		}
		if e = s.verifyRoot(); e != nil {
			return fail(e)
		}
		s.lock, e = r.OpenFile(lockName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if e != nil && !errors.Is(e, os.ErrExist) {
			return fail(e)
		}
		fresh = e == nil
	}
	if !fresh {
		e = retrySharing(func() error { var e error; s.lock, e = openPrivate(r, lockName, os.O_RDWR); return e })
		if errors.Is(e, os.ErrNotExist) {
			return fail(fmt.Errorf("%w: lock missing", ErrCorrupt))
		}
		if e != nil {
			return fail(e)
		}
	}
	if e = s.verifyLock(); e != nil {
		return fail(e)
	}
	if e = lockFile(s.lock, fresh); e != nil {
		return fail(e)
	}
	if e = s.verifyLock(); e != nil {
		return fail(e)
	}
	if _, e = inspectDir(r); e != nil {
		return fail(e)
	}
	if fresh {
		// Never bootstrap over an interrupted or externally supplied snapshot.
		for _, name := range []string{stateName, stageName} {
			if _, e = r.Lstat(name); !errors.Is(e, os.ErrNotExist) {
				if e == nil {
					return fail(ErrCorrupt)
				}
				return fail(e)
			}
		}
		_, e = s.write(Preferences{Theme: "system", Locale: "system", Revision: 1}, nil)
	} else {
		var prior stateProof
		_, prior, e = s.read()
		if e == nil {
			e = s.removePending(prior)
		}
		prior.release()
	}
	if e != nil {
		return fail(e)
	}
	return s, nil
}

// Inspect only names, never contents, of an unknown directory.
func inspectDir(r *os.Root) (bool, error) {
	f, e := r.Open(".")
	if e != nil {
		return false, e
	}
	defer f.Close()
	names, e := f.Readdirnames(4)
	if e != nil && !errors.Is(e, io.EOF) {
		return false, e
	}
	for _, n := range names {
		if n != stateName && n != stageName && n != lockName {
			return false, ErrCorrupt
		}
	}
	return len(names) == 0, nil
}

func safeDirectory(i os.FileInfo, private bool) bool {
	return i != nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0 && owned(i, private)
}
func privateRegular(i os.FileInfo) bool {
	return i != nil && i.Mode().IsRegular() && owned(i, true)
}
func openPrivate(r *os.Root, name string, flags int) (*os.File, error) {
	i, e := r.Lstat(name)
	if e != nil {
		return nil, e
	}
	if !privateRegular(i) {
		return nil, ErrCorrupt
	}
	f, e := regularOpen(r, name, flags)
	if e != nil {
		return nil, e
	}
	j, e := f.Stat()
	if e != nil {
		_ = f.Close()
		return nil, e
	}
	if !privateRegular(j) || !os.SameFile(i, j) || !singleLink(f, j) {
		_ = f.Close()
		return nil, ErrCorrupt
	}
	return f, nil
}

// Preserve a precise sharing-violation error for bounded Windows retries,
// while a missing/replaced ownership path is an integrity failure.
func identityError(e error) error {
	if errors.Is(e, os.ErrNotExist) {
		return ErrCorrupt
	}
	return e
}
func (s *Store) verifyRoot() error {
	if s.root == nil || s.parent == nil {
		return os.ErrClosed
	}
	if s.invalid {
		return ErrCorrupt
	}
	p, e := s.parent.Stat(".")
	if e != nil {
		return identityError(e)
	}
	if !safeDirectory(p, false) || !os.SameFile(s.parentID, p) {
		return ErrCorrupt
	}
	v, e := os.Lstat(s.parentDir)
	if e != nil {
		return identityError(e)
	}
	if !safeDirectory(v, false) || !os.SameFile(p, v) {
		return ErrCorrupt
	}
	r, e := s.root.Stat(".")
	if e != nil {
		return identityError(e)
	}
	if !safeDirectory(r, true) || !os.SameFile(s.rootID, r) {
		return ErrCorrupt
	}
	child, e := s.parent.Lstat(s.leaf)
	if e != nil {
		return identityError(e)
	}
	if !safeDirectory(child, true) || !os.SameFile(r, child) {
		return ErrCorrupt
	}
	v, e = os.Lstat(s.dir)
	if e != nil {
		return identityError(e)
	}
	if !safeDirectory(v, true) || !os.SameFile(r, v) {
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
	if e != nil {
		return identityError(e)
	}
	if !privateRegular(held) || !singleLink(s.lock, held) {
		return ErrCorrupt
	}
	for _, name := range []string{lockName, filepath.Join(s.dir, lockName)} {
		var i os.FileInfo
		var e error
		if name == lockName {
			i, e = s.root.Lstat(name)
		} else {
			i, e = os.Lstat(name)
		}
		if e != nil {
			return identityError(e)
		}
		if !privateRegular(i) || !os.SameFile(held, i) {
			return ErrCorrupt
		}
	}
	return nil
}

func (s *Store) Get() (Preferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil {
		return Preferences{}, os.ErrClosed
	}
	p, proof, e := s.read()
	proof.release()
	return p, e
}

// Update atomically replaces both preferences at expectedRevision. On a
// stale revision it returns the current preferences and ErrConflict. After a
// publication followed by a directory-sync error it returns the published
// preferences and ErrDurability; do not retry with the obsolete revision.
func (s *Store) Update(expectedRevision uint64, theme, locale string) (Preferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil {
		return Preferences{}, os.ErrClosed
	}
	p, prior, e := s.read()
	defer prior.release()
	if e != nil {
		return Preferences{}, e
	}
	if p.Revision != expectedRevision {
		return p, ErrConflict
	}
	next := Preferences{Theme: theme, Locale: locale, Revision: p.Revision}
	if !next.valid() {
		return p, ErrInvalid
	}
	if p == next {
		return p, nil
	}
	if p.Revision == maxRevision {
		return p, fmt.Errorf("%w: revision exhausted", ErrInvalid)
	}
	next.Revision++
	published, e := s.write(next, &prior)
	if published {
		return next, e
	}
	if errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrCorrupt) || errors.Is(e, os.ErrClosed) {
		return Preferences{}, e
	}
	// An ordinary pre-publication failure returns the old snapshot only
	// if it is still exactly visible; never assert that a substituted state
	// is the authoritative previous revision.
	if check := retrySharing(func() error { return s.verifyPrior(&prior) }); check != nil {
		return Preferences{}, errors.Join(e, check)
	}
	return p, e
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
	s.rootID = nil
	s.parentID = nil
	return e
}
