//go:build linux

package processes

import (
	"crypto/rand"
	"errors"
	"io"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

var errChromiumWorkdir = errors.New("Chromium private working-directory ownership or empty cleanup could not be confirmed; retained for recovery")

// One watchdog, one new empty directory, with the original profile and lease
// descriptors held. Never adopt an existing workspace or follow a link.
type chromiumWorkingDirectory struct {
	parent      *os.Root
	parentPath  string
	parentFD    *os.File
	originalCwd *os.File
	parentInfo  os.FileInfo
	lease       *os.File
	name        string
	root        *os.Root
	fd          *os.File
	info        os.FileInfo
	entered     bool
}

func chromiumPrivateDirectory(fi os.FileInfo, ownerOnly bool) bool {
	if fi == nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Geteuid()) {
		return false
	}
	if ownerOnly {
		return fi.Mode().Perm() == 0700
	}
	// Only an already empty child within the private scratch may have
	// browser-native read/execute permission bits; never remove a writable
	// group/other directory.
	return fi.Mode().Perm()&0022 == 0
}
func chromiumSameFilesystem(a, b os.FileInfo) bool {
	s, ok := a.Sys().(*syscall.Stat_t)
	t, tok := b.Sys().(*syscall.Stat_t)
	return ok && tok && s.Dev == t.Dev
}
func chromiumSameOwnedDirectory(a, b os.FileInfo, ownerOnly bool) bool {
	return chromiumPrivateDirectory(a, ownerOnly) && chromiumPrivateDirectory(b, ownerOnly) && os.SameFile(a, b)
}
func chromiumOpenDir(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
}
func chromiumEmpty(f *os.File) bool {
	es, e := f.ReadDir(1)
	return len(es) == 0 && errors.Is(e, io.EOF)
}
func chromiumParentVerified(root *os.Root, dir string, lease *os.File, parentInfo os.FileInfo) bool {
	visible, e := os.Lstat(dir)
	held, h := root.Stat(".")
	if e != nil || h != nil || !chromiumSameOwnedDirectory(visible, held, true) || !chromiumSameOwnedDirectory(parentInfo, held, true) {
		return false
	}
	named, n := root.Lstat(leaseName)
	locked, l := lease.Stat()
	return n == nil && l == nil && named.Mode().IsRegular() && locked.Mode().IsRegular() && os.SameFile(named, locked)
}

// Called only in the dedicated, per-browser watchdog after its recovery marker
// is durable and its inherited exclusive profile lease has been authenticated.
func prepareBrowserWorkingDirectory(root *os.Root, dir string, lease *os.File, family Family) (watchdogWorkingDirectory, error) {
	if family != Chromium {
		return nil, nil
	}
	parentInfo, e := root.Stat(".")
	if e != nil || !chromiumParentVerified(root, dir, lease, parentInfo) {
		return nil, errChromiumWorkdir
	}
	parentFD, e := chromiumOpenDir(root, ".")
	if e != nil {
		return nil, errChromiumWorkdir
	}
	w := &chromiumWorkingDirectory{parent: root, parentPath: dir, parentFD: parentFD, parentInfo: parentInfo, lease: lease}
	fail := func() (watchdogWorkingDirectory, error) { _ = w.Close(); return nil, errChromiumWorkdir }
	// Retain the original watchdog cwd by descriptor, not by a mutable name.
	w.originalCwd, e = os.OpenFile(".", os.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if e != nil {
		return fail()
	}
	pf, e := parentFD.Stat()
	if e != nil || !chromiumSameOwnedDirectory(parentInfo, pf, true) {
		return fail()
	}
	w.name = supervisorWorkdirPrefix + rand.Text()
	// mkdir is exclusive: EEXIST is a failure, not permission to adopt.
	if e = root.Mkdir(w.name, 0700); e != nil {
		return fail()
	}
	// From this point, every uncertain failure deliberately retains the
	// new directory and the previously durable recovery marker.
	w.info, e = root.Lstat(w.name)
	if e != nil || !chromiumPrivateDirectory(w.info, true) || !chromiumSameFilesystem(parentInfo, w.info) {
		return fail()
	}
	w.fd, e = chromiumOpenDir(root, w.name)
	if e != nil {
		return fail()
	}
	w.root, e = root.OpenRoot(w.name)
	if e != nil {
		return fail()
	}
	if !w.verified() || !w.empty() {
		return fail()
	}
	if e = syncDir(root); e != nil {
		return fail()
	}
	return w, nil
}

func (w *chromiumWorkingDirectory) verified() bool {
	if w == nil || w.parentFD == nil || w.root == nil || w.fd == nil ||
		!chromiumParentVerified(w.parent, w.parentPath, w.lease, w.parentInfo) {
		return false
	}
	pf, e := w.parentFD.Stat()
	if e != nil || !chromiumSameOwnedDirectory(w.parentInfo, pf, true) {
		return false
	}
	named, n := w.parent.Lstat(w.name)
	held, h := w.root.Stat(".")
	fd, f := w.fd.Stat()
	return n == nil && h == nil && f == nil && chromiumSameOwnedDirectory(w.info, named, true) && chromiumSameOwnedDirectory(named, held, true) && chromiumSameOwnedDirectory(held, fd, true)
}
func (w *chromiumWorkingDirectory) empty() bool {
	f, e := chromiumOpenDir(w.root, ".")
	if e != nil {
		return false
	}
	defer f.Close()
	fi, e := f.Stat()
	return e == nil && chromiumSameOwnedDirectory(w.info, fi, true) && chromiumEmpty(f)
}

// Change only this private watchdog's cwd via the held directory descriptor.
// The browser inherits that inode with Cmd.Dir="."; no caller path is used.
func (w *chromiumWorkingDirectory) Enter() error {
	if !w.verified() || !w.empty() {
		return errChromiumWorkdir
	}
	if e := unix.Fchdir(int(w.fd.Fd())); e != nil {
		return errChromiumWorkdir
	}
	w.entered = true
	return nil
}

// List at most two entries in the exclusively created directory. No other
// profile content is ever enumerated. More than one entry is unconfirmed.
func chromiumSingleEntry(f *os.File) (string, error) {
	es, e := f.ReadDir(2)
	if len(es) > 1 || e != nil && !errors.Is(e, io.EOF) {
		return "", errChromiumWorkdir
	}
	if !errors.Is(e, io.EOF) {
		more, tail := f.ReadDir(1)
		if len(more) != 0 || !errors.Is(tail, io.EOF) {
			return "", errChromiumWorkdir
		}
	}
	if len(es) == 0 {
		return "", nil
	}
	return es[0].Name(), nil
}

// unlinkat has no inode-CAS semantics. Under the application's exclusive
// lease/private workspace model, re-observe the still-held exact inode after
// the removal and verify it now has zero links and the direct name is absent.
// If same-UID concurrent mutation interferes, never clear the recovery gate.
func chromiumConfirmedUnlinked(parent *os.Root, name string, fd *os.File, expected os.FileInfo) bool {
	held, e := fd.Stat()
	if e != nil || !held.IsDir() || !os.SameFile(expected, held) {
		return false
	}
	st, ok := held.Sys().(*syscall.Stat_t)
	if !ok || st.Nlink != 0 {
		return false
	}
	_, e = parent.Lstat(name)
	return errors.Is(e, os.ErrNotExist)
}
func (w *chromiumWorkingDirectory) removeSoleEmptyChild(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') || !w.verified() {
		return errChromiumWorkdir
	}
	fi, e := w.root.Lstat(name)
	if e != nil || !chromiumPrivateDirectory(fi, false) || !chromiumSameFilesystem(w.info, fi) {
		return errChromiumWorkdir
	}
	f, e := chromiumOpenDir(w.root, name)
	if e != nil {
		return errChromiumWorkdir
	}
	defer f.Close()
	held, e := f.Stat()
	if e != nil || !chromiumSameOwnedDirectory(fi, held, false) || !chromiumEmpty(f) {
		return errChromiumWorkdir
	}
	visible, e := w.root.Lstat(name)
	after, h := f.Stat()
	if e != nil || h != nil || !chromiumSameOwnedDirectory(fi, visible, false) || !chromiumSameOwnedDirectory(visible, after, false) || !w.verified() {
		return errChromiumWorkdir
	}
	// AT_REMOVEDIR can only remove an empty directory within the held
	// scratch. Even a race to a nonempty directory, file or link fails.
	if e = unix.Unlinkat(int(w.fd.Fd()), name, unix.AT_REMOVEDIR); e != nil {
		return errChromiumWorkdir
	}
	if !chromiumConfirmedUnlinked(w.root, name, f, fi) || !w.verified() {
		return errChromiumWorkdir
	}
	return nil
}

// Invoked only after the owned browser tree is proven gone (or a proven
// pre-exec failure with no children). Never recursively remove a directory.
func (w *chromiumWorkingDirectory) Cleanup() error {
	if !w.verified() {
		return errChromiumWorkdir
	}
	if w.entered {
		// The dedicated watchdog no longer needs the scratch cwd.
		// Restore the original held cwd, never a reconstructed pathname.
		if e := unix.Fchdir(int(w.originalCwd.Fd())); e != nil {
			return errChromiumWorkdir
		}
		w.entered = false
	}
	f, e := chromiumOpenDir(w.root, ".")
	if e != nil {
		return errChromiumWorkdir
	}
	fi, se := f.Stat()
	name, re := chromiumSingleEntry(f)
	ce := f.Close()
	if se != nil || re != nil || ce != nil || !chromiumSameOwnedDirectory(w.info, fi, true) {
		return errChromiumWorkdir
	}
	if name != "" {
		// The directory was empty before launch. Permit only the one
		// actually observed newly created empty owned subdirectory.
		if e = w.removeSoleEmptyChild(name); e != nil {
			return e
		}
	}
	if !w.verified() || !w.empty() {
		return errChromiumWorkdir
	}
	if e = unix.Unlinkat(int(w.parentFD.Fd()), w.name, unix.AT_REMOVEDIR); e != nil {
		return errChromiumWorkdir
	}
	if !chromiumConfirmedUnlinked(w.parent, w.name, w.fd, w.info) || !chromiumParentVerified(w.parent, w.parentPath, w.lease, w.parentInfo) {
		return errChromiumWorkdir
	}
	// The recovery marker is removed by the watchdog only after this
	// namespace change is durably committed.
	if e = syncDir(w.parent); e != nil {
		return errChromiumWorkdir
	}
	return nil
}
func (w *chromiumWorkingDirectory) Close() error {
	if w == nil {
		return nil
	}
	var errs []error
	if w.root != nil {
		errs = append(errs, w.root.Close())
		w.root = nil
	}
	if w.fd != nil {
		errs = append(errs, w.fd.Close())
		w.fd = nil
	}
	if w.parentFD != nil {
		errs = append(errs, w.parentFD.Close())
		w.parentFD = nil
	}
	if w.originalCwd != nil {
		errs = append(errs, w.originalCwd.Close())
		w.originalCwd = nil
	}
	return errors.Join(errs...)
}
