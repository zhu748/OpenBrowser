package kernels

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
)

var errStageOwnership = errors.New("kernel installation staging ownership could not be confirmed")

// No path below is a capability until its direct directory entry and opened
// identity have been checked. Root handles keep operations anchored on Unix
// and Windows if a containing directory is renamed during installation.
func privateDirectory(fi os.FileInfo) bool {
	return fi != nil && fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 && privateRoot(fi)
}

func sameDirectory(a, b os.FileInfo) bool {
	return privateDirectory(a) && privateDirectory(b) && os.SameFile(a, b)
}

func exactDirectory(parent *os.Root, name string, opened *os.Root, expected os.FileInfo) error {
	named, err := parent.Lstat(name)
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	actual, err := opened.Stat(".")
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	if !sameDirectory(expected, named) || !sameDirectory(named, actual) {
		return errStageOwnership
	}
	return nil
}

func exactStoreRoot(path string, opened *os.Root, expected os.FileInfo) error {
	// Root.Lstat obtains handle-based identity on Windows; ordinary os.Lstat
	// may defer identity to a later pathname reopen without compatible file
	// sharing. Observe the direct visible name through its parent instead.
	parent, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	defer parent.Close()
	named, err := parent.Lstat(filepath.Base(path))
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	actual, err := opened.Stat(".")
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	if !sameDirectory(expected, named) || !sameDirectory(named, actual) {
		return errStageOwnership
	}
	return nil
}

func (s *Store) checkInstallRoots(root, versions *os.Root) error {
	if err := exactStoreRoot(s.dir, root, s.rootInfo); err != nil {
		return err
	}
	return exactDirectory(root, "versions", versions, s.versionsInfo)
}

func (s *Store) openInstallVersions(root *os.Root) (*os.Root, error) {
	if err := exactStoreRoot(s.dir, root, s.rootInfo); err != nil {
		return nil, err
	}
	fi, err := root.Lstat("versions")
	if err != nil {
		return nil, errors.Join(errStageOwnership, err)
	}
	if !sameDirectory(fi, s.versionsInfo) {
		return nil, errStageOwnership
	}
	versions, err := root.OpenRoot("versions")
	if err != nil {
		return nil, err
	}
	if err := s.checkInstallRoots(root, versions); err != nil {
		return nil, errors.Join(err, versions.Close())
	}
	return versions, nil
}

// Directory sync through the opened tree, not its original absolute pathname.
// Windows directory-fsync durability is intentionally not claimed.
func syncOwnedDir(root *os.Root, name string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	f, err := root.Open(name)
	if err != nil {
		return err
	}
	fi, err := f.Stat()
	if err == nil && !fi.IsDir() {
		err = errStageOwnership
	}
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

type installStage struct {
	store               *Store
	root, versions, dir *os.Root
	payload             *os.Root
	name                string
	info, payloadInfo   os.FileInfo
	manifestInfo        os.FileInfo
	manifest            *os.File
	manifestBytes       []byte
	renamed             bool
	preserve            bool // payload integrity no longer established; do not recursively clean it
}

func newInstallStage(s *Store, root, versions *os.Root) (*installStage, error) {
	if err := s.checkInstallRoots(root, versions); err != nil {
		return nil, err
	}
	var name string
	for attempt := 0; attempt < 4; attempt++ {
		name = ".stage-" + rand.Text()
		err := versions.Mkdir(name, 0700)
		if errors.Is(err, os.ErrExist) {
			name = ""
			continue
		}
		if err != nil {
			return nil, err
		}
		break
	}
	if name == "" {
		return nil, errors.New("could not allocate a unique kernel stage")
	}
	// Do not delete anything by name if creation-to-open identity checks fail.
	// A wholly detached stage may be left for explicit recovery/maintenance.
	info, err := versions.Lstat(name)
	if err != nil {
		return nil, errors.Join(errStageOwnership, err)
	}
	if !privateDirectory(info) {
		return nil, errStageOwnership
	}
	dir, err := versions.OpenRoot(name)
	if err != nil {
		return nil, errors.Join(errStageOwnership, err)
	}
	stage := &installStage{store: s, root: root, versions: versions, dir: dir, name: name, info: info}
	if err := stage.check(name); err != nil {
		return nil, errors.Join(err, dir.Close())
	}
	return stage, nil
}

func (st *installStage) check(name string) error {
	if st.dir == nil {
		return errStageOwnership
	}
	if err := st.store.checkInstallRoots(st.root, st.versions); err != nil {
		return err
	}
	return exactDirectory(st.versions, name, st.dir, st.info)
}

func (st *installStage) openPayload() (*os.Root, error) {
	if err := st.check(st.name); err != nil {
		return nil, err
	}
	if err := st.dir.Mkdir("payload", 0700); err != nil {
		return nil, err
	}
	info, err := st.dir.Lstat("payload")
	if err != nil {
		return nil, errors.Join(errStageOwnership, err)
	}
	if !privateDirectory(info) {
		return nil, errStageOwnership
	}
	payload, err := st.dir.OpenRoot("payload")
	if err != nil {
		return nil, errors.Join(errStageOwnership, err)
	}
	if err := exactDirectory(st.dir, "payload", payload, info); err != nil {
		return nil, errors.Join(err, payload.Close())
	}
	st.payload = payload
	st.payloadInfo = info
	return payload, nil
}

// Hold the newly created manifest's descriptor through commit, and compare
// its exact serialized bytes before and after rename. Capturing identity
// by reopening a pathname after the write would recreate the cache race.
func (st *installStage) writeManifest(m Installed) error {
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	f, err := st.dir.OpenFile("install.json", os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	st.manifest = f
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errStageOwnership
	}
	st.manifestInfo = info
	n, err := f.Write(raw)
	if err != nil {
		return err
	}
	if n != len(raw) {
		return io.ErrShortWrite
	}
	if err := f.Sync(); err != nil {
		return err
	}
	st.manifestBytes = raw
	return st.checkManifest(true)
}

func (st *installStage) checkManifest(bytesRequired bool) error {
	if st.manifest == nil || st.manifestInfo == nil {
		return errStageOwnership
	}
	fi, err := st.dir.Lstat("install.json")
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	actual, err := st.manifest.Stat()
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	if !fi.Mode().IsRegular() || !actual.Mode().IsRegular() ||
		!os.SameFile(fi, st.manifestInfo) || !os.SameFile(fi, actual) {
		return errStageOwnership
	}
	if bytesRequired {
		size := int64(len(st.manifestBytes))
		if size <= 0 || actual.Size() != size || fi.Size() != size {
			return errStageOwnership
		}
		got, err := io.ReadAll(io.NewSectionReader(st.manifest, 0, size+1))
		if err != nil {
			return err
		}
		if !bytes.Equal(got, st.manifestBytes) {
			return errStageOwnership
		}
		updated, err := st.dir.Lstat("install.json")
		if err != nil || !updated.Mode().IsRegular() || !os.SameFile(updated, actual) || updated.Size() != size {
			return errors.Join(errStageOwnership, err)
		}
	}
	return nil
}

func (st *installStage) checkReady(name string) error {
	if err := st.check(name); err != nil {
		return err
	}
	if st.payload == nil || st.manifestInfo == nil {
		return errStageOwnership
	}
	if err := exactDirectory(st.dir, "payload", st.payload, st.payloadInfo); err != nil {
		return err
	}
	if err := st.checkManifest(true); err != nil {
		return err
	}
	// No scratch or other top-level entries may become installed content.
	entries, err := boundedKernelDir(context.Background(), st.dir, ".", 2)
	if err != nil {
		return errors.Join(errStageOwnership, err)
	}
	if len(entries) != 2 || entries[0].Name() != "install.json" || entries[1].Name() != "payload" {
		return errStageOwnership
	}
	return nil
}

// Directory/manifest identity alone cannot certify the data that will run.
// Hash the pinned payload at the publication boundary and check its visible
// association again after the hash; a damaged tree may contain unknown data
// and is retained for explicit reconciliation, never recursively cleaned.
func (st *installStage) verifyPayload(ctx context.Context, name, digest string) error {
	if err := st.checkReady(name); err != nil {
		return err
	}
	actual, err := treeHash(ctx, st.payload)
	if err != nil || actual != digest {
		st.preserve = true
		if err != nil && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) {
			return err
		}
		return errors.Join(ErrIntegrity, err)
	}
	return st.checkReady(name)
}

func (st *installStage) close() error {
	var err error
	if st.payload != nil {
		err = st.payload.Close()
		st.payload = nil
	}
	if st.manifest != nil {
		err = errors.Join(err, st.manifest.Close())
		st.manifest = nil
	}
	if st.dir != nil {
		err = errors.Join(err, st.dir.Close())
		st.dir = nil
	}
	return err
}

// clearStageChildren walks an already-open, private payload directory, opening
// and checking every child directory relative to that handle before descent.
// It never follows an archive symlink to clean its target and never uses
// RemoveAll on a pathname that can be substituted after checking ownership.
// Nonrecursive removal is the portable last step: if a directory gets
// replaced by a nonempty unrelated one, Remove fails rather than deleting it.
func clearStageChildren(dir *os.Root, depth int, budget *int) error {
	if depth > maxPathDepth {
		return errStageOwnership
	}
	entries, err := boundedKernelDir(context.Background(), dir, ".", *budget)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		*budget = *budget - 1
		if *budget < 0 || !safeComponent(entry.Name()) {
			return errStageOwnership
		}
		name := entry.Name()
		before, err := dir.Lstat(name)
		if err != nil {
			return errors.Join(errStageOwnership, err)
		}
		if before.IsDir() {
			if !privateDirectory(before) {
				return errStageOwnership
			}
			child, err := dir.OpenRoot(name)
			if err != nil {
				return errors.Join(errStageOwnership, err)
			}
			err = func() error {
				if err := exactDirectory(dir, name, child, before); err != nil {
					return err
				}
				if err := clearStageChildren(child, depth+1, budget); err != nil {
					return err
				}
				if err := exactDirectory(dir, name, child, before); err != nil {
					return err
				}
				return dir.Remove(name)
			}()
			if err = errors.Join(err, child.Close()); err != nil {
				return err
			}
			continue
		}
		// Extracted regular files, hardlinks and symlink entries may be
		// removed without traversing them. Refuse an unexpected special file.
		if !before.Mode().IsRegular() && before.Mode()&os.ModeSymlink == 0 {
			return errStageOwnership
		}
		after, err := dir.Lstat(name)
		if err != nil {
			return errors.Join(errStageOwnership, err)
		}
		if before.Mode().Type() != after.Mode().Type() || !os.SameFile(before, after) {
			return errStageOwnership
		}
		if err := dir.Remove(name); err != nil {
			return err
		}
	}
	return nil
}

// cleanup knows only the stage it opened. If its parent, payload or manifest
// identity changed, leave the stage untouched rather than deleting a
// substituted pathname or guessing where the original went.
func (st *installStage) cleanup() error {
	if st.renamed || st.preserve {
		return nil
	}
	if err := st.check(st.name); err != nil {
		return err
	}
	entries, err := boundedKernelDir(context.Background(), st.dir, ".", 2)
	if err != nil {
		return err
	}
	// Validate all top-level entries before removing any. A partially written
	// unobserved manifest or undeleted scratch is retained rather than guessed.
	for _, entry := range entries {
		switch entry.Name() {
		case "payload":
			if st.payload == nil {
				return errStageOwnership
			}
			if err := exactDirectory(st.dir, "payload", st.payload, st.payloadInfo); err != nil {
				return err
			}
		case "install.json":
			if err := st.checkManifest(false); err != nil {
				return err
			}
		default:
			return errStageOwnership
		}
	}
	if st.payload != nil {
		budget := maxTreePaths
		if err := clearStageChildren(st.payload, 0, &budget); err != nil {
			return err
		}
		if err := st.check(st.name); err != nil {
			return err
		}
		if err := exactDirectory(st.dir, "payload", st.payload, st.payloadInfo); err != nil {
			return err
		}
		if err := st.dir.Remove("payload"); err != nil {
			return err
		}
		if err := st.payload.Close(); err != nil {
			return err
		}
		st.payload = nil
	}
	if st.manifestInfo != nil {
		if err := st.checkManifest(false); err != nil {
			return err
		}
		if err := st.dir.Remove("install.json"); err != nil {
			return err
		}
		if err := st.manifest.Close(); err != nil {
			return err
		}
		st.manifest = nil
	}
	if err := st.check(st.name); err != nil {
		return err
	}
	if entries, err := boundedKernelDir(context.Background(), st.dir, ".", 0); err != nil || len(entries) != 0 {
		return errors.Join(errStageOwnership, err)
	}
	// This cannot recursively remove a substituted directory. Portable
	// Unix/Windows directory names do not support an atomic identity-CAS
	// unlink; the freshly checked, random private stage must also be empty.
	return st.versions.Remove(st.name)
}
