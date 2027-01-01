package processes

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const leaseName = ".openbrowser-supervisor.lock"

// AcquireStoppedDataLease is for trusted backend snapshot/migration code
// only. The caller supplies the already selected existing direct profile
// directory, never a renderer-controlled path. Retain the returned closer
// throughout reading/snapshotting the data to prevent concurrent Start
// across managers; an ordinary status lookup alone is not sufficient.
func AcquireStoppedDataLease(dataRoot, dataDir string) (io.Closer, error) {
	dir, err := managedDataDir(dataRoot, dataDir)
	if err != nil {
		return nil, err
	}
	lock, err := lease(dir)
	if err != nil {
		return nil, err
	}
	// The marker may have been written by a browser owner that exited just
	// before we acquired the lock. Check only after exclusive acquisition.
	if err := checkRecovery(dir); err != nil {
		return nil, errors.Join(err, lock.Close())
	}
	return lock, nil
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
