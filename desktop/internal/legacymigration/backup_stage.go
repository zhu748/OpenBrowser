package legacymigration

import (
	"context"
	"crypto/rand"
	"os"
)

// A published private output uses an exclusively created named temporary
// file. For database snapshots this happens only after SQLite finishes on
// anonymous scratch; group metadata also uses this boundary after approval.
// No recursive cleanup or operation on an arbitrary caller path is allowed.
type snapshotStage struct {
	dst      *backupRoot
	name     string
	file     *os.File
	identity os.FileInfo
	preserve bool
}

func newSnapshotStage(dst *backupRoot) (*snapshotStage, error) {
	return newPrivateOutputStage(dst, ".legacy-snapshot-")
}

// prefix is a fixed internal artifact-specific constant, never caller input.
func newPrivateOutputStage(dst *backupRoot, prefix string) (*snapshotStage, error) {
	if e := dst.verify(); e != nil {
		return nil, e
	}
	name := prefix + rand.Text()
	f, e := dst.root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		return nil, ErrDestination
	}
	i, e := f.Stat()
	if e != nil || !i.Mode().IsRegular() || !backupPrivateFile(f) {
		_ = f.Close()
		return nil, ErrDestination
	}
	s := &snapshotStage{dst: dst, name: name, file: f, identity: i}
	if e = s.checkName(name); e != nil {
		_ = f.Close()
		return nil, e
	}
	return s, nil
}
func (s *snapshotStage) checkName(name string) error {
	if e := s.dst.verify(); e != nil {
		return e
	}
	named, e := s.dst.root.Lstat(name)
	if e != nil || !named.Mode().IsRegular() || !os.SameFile(named, s.identity) {
		return ErrDestination
	}
	held, e := s.file.Stat()
	if e != nil || !held.Mode().IsRegular() || !os.SameFile(named, held) || !backupPrivateFile(s.file) {
		return ErrDestination
	}
	return nil
}
func (s *snapshotStage) verify(ctx context.Context, name string, expected [32]byte, size int64) error {
	if e := s.checkName(name); e != nil {
		return e
	}
	sha, e := digestBackupFile(ctx, s.file, size)
	if e != nil {
		return e
	}
	if sha != expected {
		return ErrIntegrity
	}
	return s.checkName(name)
}
func (s *snapshotStage) finish() {
	// Only remove a still-identified prepublication temporary name. A
	// detached root, replaced entry or uncertain publication stays private
	// for later explicit review. Never remove published data in this defer.
	if !s.preserve && s.checkName(s.name) == nil {
		_ = s.dst.root.Remove(s.name)
	}
	_ = s.file.Close()
}
