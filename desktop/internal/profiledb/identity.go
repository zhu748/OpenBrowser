package profiledb

import (
	"os"
	"path/filepath"
)

// All operations run under Store.mu (or exclusively during initial Open).
// Root handles prevent identity reuse even if an ancestor is detached. The
// visible path check also prevents an absolute consumer from addressing a
// different tree than the one validated through the pinned handles.
func (s *Store) verifyRoot() error {
	if s.closed || s.root == nil || s.parent == nil {
		return ErrClosed
	}
	if s.invalid {
		return ErrCorrupt
	}
	parent, e := s.parent.Stat(".")
	if e != nil || !safeDir(parent) || !os.SameFile(s.parentID, parent) {
		return ErrCorrupt
	}
	visible, e := os.Lstat(s.parentDir)
	if e != nil || !safeDir(visible) || !os.SameFile(parent, visible) {
		return ErrCorrupt
	}
	root, e := s.root.Stat(".")
	if e != nil || !safeDir(root) || !os.SameFile(s.rootID, root) {
		return ErrCorrupt
	}
	child, e := s.parent.Lstat(s.leaf)
	if e != nil || !safeDir(child) || !os.SameFile(root, child) {
		return ErrCorrupt
	}
	visible, e = os.Lstat(s.dir)
	if e != nil || !safeDir(visible) || !os.SameFile(root, visible) {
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
	if e != nil || !privateRegular(held) || !singleLink(s.lock, held) {
		return ErrCorrupt
	}
	visible, e := s.root.Lstat(lockName)
	if e != nil || !privateRegular(visible) || !os.SameFile(held, visible) {
		return ErrCorrupt
	}
	visible, e = os.Lstat(filepath.Join(s.dir, lockName))
	if e != nil || !privateRegular(visible) || !os.SameFile(held, visible) {
		return ErrCorrupt
	}
	return nil
}
func (s *Store) verifyIdentity() error {
	if e := s.verifyLock(); e != nil {
		return e
	}
	// Only the original bootstrap commit is allowed before data is opened.
	if s.data == nil {
		return nil
	}
	held, e := s.data.Stat(".")
	if e != nil || !safeDir(held) || !os.SameFile(s.dataID, held) {
		return ErrCorrupt
	}
	child, e := s.root.Lstat(browserData)
	if e != nil || !safeDir(child) || !os.SameFile(held, child) {
		return ErrCorrupt
	}
	visible, e := os.Lstat(s.DataRoot())
	if e != nil || !safeDir(visible) || !os.SameFile(held, visible) {
		return ErrCorrupt
	}
	return nil
}
func (s *Store) visibleDataDirectory(id string, expected os.FileInfo, private bool) (os.FileInfo, error) {
	if !idPattern.MatchString(id) || s.data == nil {
		return nil, ErrCorrupt
	}
	if e := s.verifyIdentity(); e != nil {
		return nil, e
	}
	held, e := s.data.Lstat(id)
	if e != nil || !safeDir(held) || (private && !privateCandidateDir(held)) || (expected != nil && !os.SameFile(expected, held)) {
		return nil, ErrCorrupt
	}
	visible, e := os.Lstat(filepath.Join(s.DataRoot(), id))
	if e != nil || !safeDir(visible) || (private && !privateCandidateDir(visible)) || !os.SameFile(held, visible) {
		return nil, ErrCorrupt
	}
	return held, nil
}
func privateRegular(i os.FileInfo) bool {
	return i != nil && i.Mode().IsRegular() && owned(i, true)
}
func openRegular(r *os.Root, name string, flags int) (*os.File, error) {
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
	if e != nil || !privateRegular(j) || !os.SameFile(i, j) || !singleLink(f, j) {
		_ = f.Close()
		return nil, ErrCorrupt
	}
	return f, nil
}
