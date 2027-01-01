package workspacecatalog

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
)

const stateName = "workspace-catalog-v1.sqlite"
const lockName = "workspace-catalog-v1.lock"

type stateProof struct {
	info   os.FileInfo
	digest [sha256.Size]byte
	file   *os.File
}

func (p *stateProof) release() {
	if p.file != nil {
		_ = p.file.Close()
	}
	*p = stateProof{}
}
func (p stateProof) matches(q stateProof) bool {
	return p.info != nil && q.info != nil && os.SameFile(p.info, q.info) && p.digest == q.digest
}

type diskHooks struct {
	beforePublish func(*diskState, string)
	replace       func(*os.Root, string, string) error
	sync          func(*os.Root) error
}
type diskState struct {
	root, parent                                   *os.Root
	original, originalParent, dir, parentDir, leaf string
	rootID, parentID                               os.FileInfo
	lock                                           *os.File
	proof                                          stateProof
	hooks                                          diskHooks
}

func openDisk(dir string, hooks diskHooks) (*diskState, bool, []byte, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || filepath.Dir(dir) == dir || !localPath(dir) {
		return nil, false, nil, ErrInvalid
	}
	originalParent := filepath.Dir(dir)
	parentInfo, e := os.Lstat(originalParent)
	if e != nil || !ordinaryDir(parentInfo) {
		return nil, false, nil, ErrInvalid
	}
	parentDir, e := filepath.EvalSymlinks(originalParent)
	if e != nil || !localPath(parentDir) {
		return nil, false, nil, ErrInvalid
	}
	parent, e := os.OpenRoot(parentDir)
	if e != nil {
		return nil, false, nil, ErrInvalid
	}
	d := &diskState{parent: parent, original: dir, originalParent: originalParent, parentDir: parentDir, leaf: filepath.Base(dir), parentID: parentInfo, hooks: hooks}
	fail := func(e error) (*diskState, bool, []byte, error) { _ = d.close(); return nil, false, nil, e }
	d.dir = filepath.Join(parentDir, d.leaf)
	if hooks.replace == nil {
		d.hooks.replace = func(r *os.Root, from, to string) error { return r.Rename(from, to) }
	}
	if hooks.sync == nil {
		d.hooks.sync = syncRoot
	}
	d.rootID, e = parent.Lstat(d.leaf)
	if e != nil || !ordinaryDir(d.rootID) {
		return fail(ErrInvalid)
	}
	d.root, e = parent.OpenRoot(d.leaf)
	if e != nil {
		return fail(ErrInvalid)
	}
	if e = d.verifyRoot(); e != nil {
		return fail(e)
	}
	entries, e := d.names()
	if e != nil {
		return fail(e)
	}
	fresh := false
	if len(entries) == 0 {
		d.lock, e = d.root.OpenFile(lockName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		fresh = e == nil
		if e != nil && !errors.Is(e, os.ErrExist) {
			return fail(ErrCorrupt)
		}
	}
	if !fresh {
		// Database without its original lifetime lock is not new.
		d.lock, e = d.openFile(lockName, os.O_RDWR)
		if e != nil {
			return fail(ErrCorrupt)
		}
	}
	if e = d.verifyLock(); e != nil {
		return fail(e)
	}
	if ok, e := lockExclusive(d.lock); e != nil {
		return fail(ErrCorrupt)
	} else if !ok {
		return fail(ErrBusy)
	}
	if e = d.verifyLock(); e != nil {
		return fail(e)
	}
	if fresh {
		if e = d.checkLayout("", false); e != nil {
			return fail(e)
		}
		if e = d.lock.Sync(); e != nil {
			return fail(ErrCorrupt)
		}
		// Failure to persist a newly created lock is not a successful Open.
		if e = d.hooks.sync(d.root); e != nil {
			return fail(ErrCorrupt) // no database publication occurred
		}
		return d, true, nil, nil
	}
	if e = d.checkLayout("", true); e != nil {
		return fail(e)
	}
	body, proof, e := d.readProof(stateName, true)
	if e != nil {
		return fail(ErrCorrupt)
	}
	d.proof = proof
	if e = d.verifyLock(); e != nil {
		return fail(e)
	}
	return d, false, body, nil
}

func ordinaryDir(i os.FileInfo) bool { return i != nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0 }
func (d *diskState) verifyRoot() error {
	if d.root == nil || d.parent == nil {
		return ErrClosed
	}
	p, e := d.parent.Stat(".")
	if e != nil || !ordinaryDir(p) || !os.SameFile(p, d.parentID) || !safeDirectory(d.parent, p, false) {
		return ErrCorrupt
	}
	for _, name := range []string{d.parentDir, d.originalParent} {
		v, e := os.Lstat(name)
		if e != nil || !ordinaryDir(v) || !os.SameFile(v, p) {
			return ErrCorrupt
		}
	}
	held, e := d.root.Stat(".")
	if e != nil || !ordinaryDir(held) || !os.SameFile(held, d.rootID) || !safeDirectory(d.root, held, true) {
		return ErrCorrupt
	}
	child, e := d.parent.Lstat(d.leaf)
	if e != nil || !ordinaryDir(child) || !os.SameFile(child, held) {
		return ErrCorrupt
	}
	for _, name := range []string{d.dir, d.original} {
		v, e := os.Lstat(name)
		if e != nil || !ordinaryDir(v) || !os.SameFile(v, held) {
			return ErrCorrupt
		}
	}
	return nil
}
func (d *diskState) openFile(name string, flags int) (*os.File, error) {
	i, e := d.root.Lstat(name)
	if e != nil {
		return nil, e
	}
	if !i.Mode().IsRegular() {
		return nil, ErrCorrupt
	}
	f, e := regularOpen(d.root, name, flags)
	if e != nil {
		return nil, e
	}
	j, e := f.Stat()
	if e != nil || !j.Mode().IsRegular() || !os.SameFile(i, j) || !safeFile(f, j, d.root, d.rootID) {
		_ = f.Close()
		return nil, ErrCorrupt
	}
	return f, nil
}
func (d *diskState) verifyLock() error {
	if e := d.verifyRoot(); e != nil {
		return e
	}
	if d.lock == nil {
		return ErrCorrupt
	}
	held, e := d.lock.Stat()
	if e != nil || !held.Mode().IsRegular() || held.Size() != 0 || !safeFile(d.lock, held, d.root, d.rootID) {
		return ErrCorrupt
	}
	named, e := d.root.Lstat(lockName)
	if e != nil || !named.Mode().IsRegular() || !os.SameFile(held, named) {
		return ErrCorrupt
	}
	return nil
}
func (d *diskState) names() ([]string, error) {
	f, e := d.root.Open(".")
	if e != nil {
		return nil, ErrCorrupt
	}
	defer f.Close()
	entries, e := f.ReadDir(4)
	if e != nil && !errors.Is(e, io.EOF) {
		return nil, ErrCorrupt
	}
	if len(entries) > 3 {
		return nil, ErrCorrupt
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names, nil
}
func (d *diskState) checkLayout(stage string, hasState bool) error {
	if e := d.verifyRoot(); e != nil {
		return e
	}
	names, e := d.names()
	if e != nil {
		return e
	}
	want := map[string]bool{lockName: true}
	if hasState {
		want[stateName] = true
	}
	if stage != "" {
		want[stage] = true
	}
	if len(names) != len(want) {
		return ErrCorrupt
	}
	for _, name := range names {
		if !want[name] {
			return ErrCorrupt
		}
		delete(want, name)
	}
	return nil
}

// readProof always reads and hashes every authoritative byte. Only actual
// SQLite deserialization requires a retained image; identity-only proof
// paths use a fixed-size streaming buffer, with the same before/after
// size, identity, private permissions and visible-entry checks.
func (d *diskState) readProof(name string, retainBody bool) ([]byte, stateProof, error) {
	f, e := d.openFile(name, os.O_RDONLY)
	if e != nil {
		return nil, stateProof{}, e
	}
	fail := func(e error) ([]byte, stateProof, error) { _ = f.Close(); return nil, stateProof{}, e }
	before, e := f.Stat()
	if e != nil || before.Size() < pageSize || before.Size() > maxDatabaseBytes {
		return fail(ErrCorrupt)
	}
	var body []byte
	var n int64
	var digest [sha256.Size]byte
	limited := io.LimitReader(f, maxDatabaseBytes+1)
	if retainBody {
		body, e = io.ReadAll(limited)
		n = int64(len(body))
		digest = sha256.Sum256(body)
	} else {
		h := sha256.New()
		n, e = io.CopyBuffer(h, limited, make([]byte, 32<<10))
		copy(digest[:], h.Sum(nil))
	}
	if e != nil {
		return fail(ErrCorrupt)
	}
	after, e := f.Stat()
	named, ne := d.root.Lstat(name)
	if e != nil || ne != nil || !named.Mode().IsRegular() || !os.SameFile(before, after) || !os.SameFile(after, named) ||
		n != before.Size() || after.Size() != before.Size() || named.Size() != after.Size() ||
		!after.ModTime().Equal(before.ModTime()) || !named.ModTime().Equal(after.ModTime()) || !safeFile(f, after, d.root, d.rootID) {
		return fail(ErrCorrupt)
	}
	return body, stateProof{after, digest, f}, nil
}
func (d *diskState) checkState(stage string, retainBody bool) ([]byte, error) {
	if e := d.verifyLock(); e != nil {
		return nil, e
	}
	hasState := d.proof.file != nil
	if e := d.checkLayout(stage, hasState); e != nil {
		return nil, e
	}
	if !hasState {
		return nil, nil
	}
	body, proof, e := d.readProof(stateName, retainBody)
	defer proof.release()
	if e != nil || !d.proof.matches(proof) {
		return nil, ErrCorrupt
	}
	if e = d.verifyLock(); e != nil {
		return nil, e
	}
	if e = d.checkLayout(stage, hasState); e != nil {
		return nil, e
	}
	return body, nil
}
func (d *diskState) checkStateOnly(stage string) error {
	_, e := d.checkState(stage, false)
	return e
}
func (d *diskState) stageMatches(name string, proof stateProof) bool {
	_, actual, e := d.readProof(name, false)
	defer actual.release()
	return e == nil && proof.matches(actual)
}
func (d *diskState) publish(ctx context.Context, body []byte) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	if !validSQLiteHeader(body) {
		return ErrCorrupt
	}
	if e := d.checkStateOnly(""); e != nil {
		return e
	}
	stage := ".workspace-stage-" + rand.Text()
	f, e := d.root.OpenFile(stage, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		return ErrCorrupt
	}
	initial, e := f.Stat()
	if e != nil || !initial.Mode().IsRegular() || !safeFile(f, initial, d.root, d.rootID) {
		_ = f.Close()
		return ErrCorrupt
	}
	n, e := f.Write(body)
	if e != nil || n != len(body) || f.Sync() != nil {
		_ = f.Close()
		return ErrCorrupt
	}
	_, proof, e := d.readProof(stage, false)
	ce := f.Close()
	if e != nil || ce != nil || !os.SameFile(initial, proof.info) || proof.digest != sha256.Sum256(body) {
		proof.release()
		return ErrCorrupt
	}
	committed := false
	attempted := false
	defer func() {
		if !committed {
			// Only known private stage before an unambiguous publication
			// attempt is eligible for cleanup. Unknown leftovers are retained.
			if !attempted && d.verifyLock() == nil && d.stageMatches(stage, proof) {
				if e := d.checkStateOnly(stage); e == nil {
					_ = d.root.Remove(stage)
				}
			}
			proof.release()
		}
	}()
	if d.hooks.beforePublish != nil {
		d.hooks.beforePublish(d, stage)
	}
	if e = d.checkStateOnly(stage); e != nil {
		return e
	}
	if !d.stageMatches(stage, proof) {
		return ErrCorrupt
	}
	if e = d.verifyLock(); e != nil {
		return e
	}
	if e = ctx.Err(); e != nil {
		return e
	}
	attempted = true
	if d.proof.file == nil {
		// The initial publication never replaces a newly appeared file.
		if e = d.root.Link(stage, stateName); e != nil {
			if e = d.checkStateOnly(stage); e == nil && d.stageMatches(stage, proof) {
				attempted = false
				return ErrCorrupt
			}
			return ErrPublicationUnconfirmed
		}
		named, e := d.root.Lstat(stateName)
		old, oe := d.root.Lstat(stage)
		if e != nil || oe != nil || !named.Mode().IsRegular() || !old.Mode().IsRegular() || !os.SameFile(named, proof.info) || !os.SameFile(old, proof.info) || d.verifyLock() != nil || d.checkLayout(stage, true) != nil {
			return ErrPublicationUnconfirmed
		}
		if e = d.root.Remove(stage); e != nil {
			return ErrPublicationUnconfirmed
		}
	} else if e = d.hooks.replace(d.root, stage, stateName); e != nil {
		if e = d.checkStateOnly(stage); e == nil && d.stageMatches(stage, proof) {
			attempted = false
			return ErrCorrupt
		}
		return ErrPublicationUnconfirmed
	}
	committed = true
	d.proof.release()
	d.proof = proof
	syncErr := d.hooks.sync(d.root)
	// A cancellation after the native publication cannot turn a verified
	// visible new snapshot into a false refusal. Reconcile exact bytes.
	if e = d.checkStateOnly(""); e != nil {
		return ErrPublicationUnconfirmed
	}
	if syncErr != nil {
		return ErrDurability
	}
	return nil
}
func (d *diskState) close() error {
	d.proof.release()
	var e error
	if d.lock != nil {
		e = errors.Join(e, d.lock.Close())
		d.lock = nil
	}
	if d.root != nil {
		e = errors.Join(e, d.root.Close())
		d.root = nil
	}
	if d.parent != nil {
		e = errors.Join(e, d.parent.Close())
		d.parent = nil
	}
	return e
}
