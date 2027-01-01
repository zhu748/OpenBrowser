package profilebackup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
)

// A locked store pins the app directory, backup root, both publication
// directories and exact quota lock for the whole operation. Operations may
// not silently follow a replacement pathname or publish into a detached tree.
type lockedStore struct {
	*os.Root
	store             *Store
	parent            *os.Root
	snapshots, stages *os.Root
	lock              *os.File
}

func checkVisibleParent(name string, held *os.Root) error {
	visible, e := os.Lstat(name)
	actual, h := held.Stat(".")
	if e != nil || h != nil || !visible.IsDir() || visible.Mode()&os.ModeSymlink != 0 || !os.SameFile(visible, actual) || (runtime.GOOS != "windows" && visible.Mode().Perm()&0022 != 0) {
		return ErrUnsafe
	}
	return nil
}

func sameChild(root *os.Root, name string, held *os.Root) error {
	if e := checkDir(root, name); e != nil {
		return e
	}
	visible, e := root.Lstat(name)
	actual, h := held.Stat(".")
	if e != nil || h != nil || !privateDirectory(actual) || !os.SameFile(visible, actual) {
		return ErrUnsafe
	}
	return nil
}

func openChild(root *os.Root, name string) (*os.Root, error) {
	if e := checkDir(root, name); e != nil {
		return nil, e
	}
	before, e := root.Lstat(name)
	if e != nil {
		return nil, e
	}
	child, e := root.OpenRoot(name)
	if e != nil {
		return nil, e
	}
	actual, h := child.Stat(".")
	if h != nil || !os.SameFile(before, actual) {
		_ = child.Close()
		return nil, ErrUnsafe
	}
	if e = sameChild(root, name, child); e != nil {
		_ = child.Close()
		return nil, e
	}
	return child, nil
}

func (g *lockedStore) validate() error {
	if e := checkVisibleParent(filepath.Dir(g.store.dir), g.parent); e != nil {
		return e
	}
	if e := sameChild(g.parent, rootName, g.Root); e != nil {
		return e
	}
	if e := sameChild(g.Root, snapshotDir, g.snapshots); e != nil {
		return e
	}
	if e := sameChild(g.Root, restoreDir, g.stages); e != nil {
		return e
	}
	visible, e := g.Root.Lstat(".store.lock")
	actual, h := g.lock.Stat()
	if e != nil || h != nil || !visible.Mode().IsRegular() || !actual.Mode().IsRegular() || !os.SameFile(visible, actual) || !noExtraLinks(g.lock) || (runtime.GOOS != "windows" && visible.Mode().Perm()&0077 != 0) {
		return ErrUnsafe
	}
	return nil
}

func (g *lockedStore) collection(name string) (*os.Root, error) {
	if e := g.validate(); e != nil {
		return nil, e
	}
	switch name {
	case snapshotDir:
		return g.snapshots, nil
	case restoreDir:
		return g.stages, nil
	}
	return nil, ErrInvalid
}

func (g *lockedStore) close() {
	if g.lock != nil {
		_ = g.lock.Close()
	}
	for _, r := range []*os.Root{g.stages, g.snapshots, g.Root, g.parent} {
		if r != nil {
			_ = r.Close()
		}
	}
}

// An opened copy keeps its directory and payload identities pinned until the
// last verification. Metadata is independently reread to reject replacement
// receipts between the initial verification and candidate publication.
type openedCopy struct {
	guard                      *lockedStore
	parent, directory, payload *os.Root
	id                         string
}

func (c *openedCopy) validate() error {
	if e := c.guard.validate(); e != nil {
		return e
	}
	return errors.Join(sameChild(c.parent, c.id, c.directory), sameChild(c.directory, "payload", c.payload))
}

func (c *openedCopy) close() {
	_ = c.payload.Close()
	_ = c.directory.Close()
}

func (c *openedCopy) verify(ctx context.Context, m Manifest, meta any) error {
	if e := c.validate(); e != nil {
		return e
	}
	info, e := walk(ctx, c.payload, nil, false)
	if e != nil {
		return e
	}
	if !match(m, info) {
		return ErrIntegrity
	}
	if e = verifyMeta(c.directory, meta); e != nil {
		return e
	}
	return c.validate()
}
