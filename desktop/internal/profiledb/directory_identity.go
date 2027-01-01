package profiledb

import "os"

// Active directories are remembered for this store's lifetime. Creation
// metadata distinguishes reused inode identifiers on normal local filesystems
// without holding 10,000 open directories. If a filesystem cannot expose a
// creation timestamp, retain an actual handle (bounded by maxRows) instead.
// This cannot establish a directory's historic identity across host restarts;
// the existing schema intentionally has no persistent filesystem ID.
type activeDirectoryIdentity struct {
	info   os.FileInfo
	birth  directoryBirth
	pinned *os.File
}

type directoryBirth struct {
	seconds int64
	nanos   int64
	valid   bool
}

func (i *activeDirectoryIdentity) release() {
	if i != nil && i.pinned != nil {
		_ = i.pinned.Close()
		i.pinned = nil
	}
}
func (s *Store) rememberActive(id string, expected os.FileInfo) (*activeDirectoryIdentity, error) {
	info, e := s.visibleDataDirectory(id, expected, false)
	if e != nil {
		return nil, e
	}
	f, e := s.data.Open(id)
	if e != nil {
		return nil, e
	}
	st, e := f.Stat()
	if e != nil || !safeDir(st) || !os.SameFile(st, info) {
		_ = f.Close()
		return nil, ErrCorrupt
	}
	birth := fileBirth(f, st)
	proof := &activeDirectoryIdentity{info: st, birth: birth}
	// Keep the measured directory open until the visible name has been
	// rechecked; only then do birth-capable filesystems release the handle.
	if _, e = s.visibleDataDirectory(id, st, false); e != nil {
		_ = f.Close()
		return nil, e
	}
	if birth.valid {
		_ = f.Close()
	} else {
		proof.pinned = f
	}
	return proof, nil
}
func (s *Store) checkActive(id string) (os.FileInfo, error) {
	expected := s.activeDirs[id]
	if expected == nil {
		return nil, ErrCorrupt
	}
	info, e := s.visibleDataDirectory(id, expected.info, false)
	if e != nil {
		return nil, e
	}
	if expected.pinned != nil {
		st, e := expected.pinned.Stat()
		if e != nil || !safeDir(st) || !os.SameFile(info, st) {
			return nil, ErrCorrupt
		}
	} else {
		f, e := s.data.Open(id)
		if e != nil {
			return nil, e
		}
		st, e := f.Stat()
		if e != nil || !safeDir(st) || !os.SameFile(info, st) || fileBirth(f, st) != expected.birth {
			_ = f.Close()
			return nil, ErrCorrupt
		}
		defer f.Close()
	}
	if _, e = s.visibleDataDirectory(id, info, false); e != nil {
		return nil, e
	}
	return info, nil
}
func (s *Store) forgetActive(id string) {
	if expected := s.activeDirs[id]; expected != nil {
		expected.release()
	}
	delete(s.activeDirs, id)
}
