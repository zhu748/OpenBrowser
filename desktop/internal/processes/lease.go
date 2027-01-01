package processes

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const leaseName = ".openbrowser-supervisor.lock"

var ErrLeaseChanged = errors.New("managed stopped data or supervisor lease identity changed")

// StoppedDataLease owns both the directory resolved during admission and its
// exclusive lease inode. The trusted caller borrows Root for the duration of
// the transaction and must validate it before/after copying and before any
// publication. No same-user concurrent filesystem mutation is supported.
type StoppedDataLease struct {
	dataRoot, dataDir, dir string
	root                   *os.Root
	file                   *os.File
}

// Root is borrowed; Close the lease, not this root separately.
func (l *StoppedDataLease) Root() *os.Root { return l.root }

func (l *StoppedDataLease) Close() error {
	if l == nil || l.root == nil {
		return nil
	}
	root, file := l.root, l.file
	l.root, l.file = nil, nil
	return errors.Join(file.Close(), root.Close())
}

// Validate proves that the same locked inode is still the visible lease in
// the same managed directory. A replaced lock cannot stand in for ours even
// if it is another private regular file. Inspect recovery on the held root.
func (l *StoppedDataLease) Validate() error {
	if l == nil || l.root == nil || l.file == nil {
		return ErrLeaseChanged
	}
	dir, e := managedDataDir(l.dataRoot, l.dataDir)
	if e != nil || !samePath(dir, l.dir) {
		return ErrLeaseChanged
	}
	visible, e := os.Lstat(dir)
	held, h := l.root.Stat(".")
	if e != nil || h != nil || !visible.IsDir() || visible.Mode()&os.ModeSymlink != 0 || !os.SameFile(visible, held) {
		return ErrLeaseChanged
	}
	current, e := l.root.Lstat(leaseName)
	locked, h := l.file.Stat()
	if e != nil || h != nil || !current.Mode().IsRegular() || !locked.Mode().IsRegular() || !os.SameFile(current, locked) {
		return ErrLeaseChanged
	}
	if _, e = l.root.Lstat(pendingMarker); !errors.Is(e, os.ErrNotExist) {
		return ErrRecoveryRequired
	}
	return nil
}

// AcquireStoppedDataLease is for trusted backend snapshot/migration code
// only. The caller supplies the already selected existing direct profile
// directory, never a renderer-controlled path. Retain the returned closer
// throughout reading/snapshotting the data to prevent concurrent Start
// across managers; an ordinary status lookup alone is not sufficient.
func AcquireStoppedDataLease(dataRoot, dataDir string) (*StoppedDataLease, error) {
	dir, err := managedDataDir(dataRoot, dataDir)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	lock, err := leaseAt(root)
	if err != nil {
		return nil, errors.Join(err, root.Close())
	}
	// The marker may have been written by a browser owner that exited just
	// before we acquired the lock. Check only after exclusive acquisition.
	l := &StoppedDataLease{dataRoot: dataRoot, dataDir: dataDir, dir: dir, root: root, file: lock}
	if err := l.Validate(); err != nil {
		return nil, errors.Join(err, l.Close())
	}
	return l, nil
}
func managedDataDir(dataRoot, dataDir string) (string, error) {
	root, err := canon(dataRoot, true)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(dataRoot, dataDir)
	if err != nil || filepath.IsAbs(rel) || rel == "." || rel == ".." || filepath.Dir(rel) != "." {
		return "", errors.New("requires a direct managed profile directory")
	}
	fi, err := os.Lstat(dataDir)
	if err != nil {
		return "", err
	}
	if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("managed profile directory must be a real directory, not a link")
	}
	dir, err := canon(dataDir, true)
	if err != nil {
		return "", err
	}
	if !within(root, dir) || !samePath(dir, filepath.Join(root, rel)) {
		return "", errors.New("profile data directory escaped managed root")
	}
	return dir, nil
}

func lease(dir string) (*os.File, error) {
	base, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer base.Close()
	return leaseAt(base)
}

func leaseAt(base *os.Root) (*os.File, error) {
	// Keep a stable regular inode. Avoid following symlinks or special
	// files even inside the trusted profile root.
	if fi, err := base.Lstat(leaseName); err == nil {
		if !fi.Mode().IsRegular() {
			return nil, errors.New("profile lease is not a regular file")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	f, err := base.OpenFile(leaseName, os.O_RDWR|os.O_CREATE, 0600)
	if err != nil {
		return nil, err
	}
	abort := func(err error) (*os.File, error) { return nil, errors.Join(err, f.Close()) }
	if err := lockFile(f); err != nil {
		return abort(err)
	}
	current, err := base.Lstat(leaseName)
	if err != nil {
		return abort(err)
	}
	opened, err := f.Stat()
	if err != nil {
		return abort(err)
	}
	if !current.Mode().IsRegular() || !opened.Mode().IsRegular() || !os.SameFile(current, opened) {
		return abort(fmt.Errorf("profile lease identity changed during acquisition"))
	}
	return f, nil
}
