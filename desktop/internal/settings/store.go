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
	ErrInvalid    = errors.New("invalid preview settings")
	ErrConflict   = errors.New("stale settings revision")
	ErrCorrupt    = errors.New("unrecognized or damaged preview settings")
	ErrBusy       = errors.New("preview settings are open elsewhere")
	ErrDurability = errors.New("settings published, durability uncertain")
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
	mu   sync.Mutex
	root *os.Root
	lock *os.File
}

// Open accepts an absolute, dedicated directory within a trusted app-owned
// preview parent. It creates only the final component; no implicit migration.
// A cooperating process must hold the exclusive OS lock for all reads/writes.
func Open(dir string) (*Store, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir {
		return nil, ErrInvalid
	}
	parentDir, leaf := filepath.Dir(dir), filepath.Base(dir)
	if dir == parentDir {
		return nil, ErrInvalid
	}
	pi, e := os.Lstat(parentDir)
	if e != nil {
		return nil, e
	}
	if !pi.IsDir() {
		return nil, ErrInvalid
	}
	parent, e := os.OpenRoot(parentDir)
	if e != nil {
		return nil, e
	}
	defer parent.Close()
	pinned, e := parent.Stat(".")
	if e != nil {
		return nil, e
	}
	if !os.SameFile(pi, pinned) {
		return nil, ErrInvalid
	}
	if e := parent.Mkdir(leaf, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return nil, e
	}
	info, e := parent.Lstat(leaf)
	if e != nil {
		return nil, e
	}
	if !info.IsDir() || !privateOwner(info) {
		return nil, ErrInvalid
	}
	r, e := parent.OpenRoot(leaf)
	if e != nil {
		return nil, e
	}
	s := &Store{root: r}
	fail := func(e error) (*Store, error) { _ = s.Close(); return nil, e }
	id, e := r.Stat(".")
	if e != nil {
		return fail(e)
	}
	if !os.SameFile(info, id) {
		return fail(ErrInvalid)
	}
	empty, e := inspectDir(r)
	if e != nil {
		return fail(e)
	}
	fresh := false
	if empty {
		s.lock, e = r.OpenFile(lockName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if e != nil && !errors.Is(e, os.ErrExist) {
			return fail(e)
		}
		fresh = e == nil
	}
	if !fresh {
		s.lock, e = openPrivate(r, lockName, os.O_RDWR)
		if errors.Is(e, os.ErrNotExist) {
			return fail(fmt.Errorf("%w: lock missing", ErrCorrupt))
		}
		if e != nil {
			return fail(e)
		}
	}
	if e = lockFile(s.lock, fresh); e != nil {
		return fail(e)
	}
	if _, e = inspectDir(r); e != nil {
		return fail(e)
	}
	if fresh {
		// Never bootstrap over an interrupted or externally supplied snapshot.
		for _, name := range []string{stateName, stageName} {
			if _, e = r.Lstat(name); e == nil {
				return fail(ErrCorrupt)
			} else if !errors.Is(e, os.ErrNotExist) {
				return fail(e)
			}
		}
		_, e = s.write(Preferences{Theme: "system", Locale: "system", Revision: 1})
	} else {
		_, e = s.read()
		if e == nil {
			// A crash before rename may leave a stage, which is never replayed.
			if f, err := openPrivate(r, stageName, os.O_RDONLY); err == nil {
				if e = f.Close(); e == nil {
					e = r.Remove(stageName)
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				e = err
			}
		}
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
	if e != nil {
		_ = f.Close()
		return nil, e
	}
	if !os.SameFile(i, j) || !singleLink(f, j) {
		_ = f.Close()
		return nil, ErrCorrupt
	}
	return f, nil
}

func (s *Store) Get() (Preferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil {
		return Preferences{}, os.ErrClosed
	}
	return s.read()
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
	p, e := s.read()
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
	published, e := s.write(next)
	if published {
		return next, e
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
	s.root = nil
	return e
}
