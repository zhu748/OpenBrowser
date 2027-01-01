package legacymigration

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"io"
	"io/fs"
	"os"
	"runtime"
	"sync"
	"sync/atomic"

	"modernc.org/sqlite/vfs"
)

const (
	// 8 GiB existing snapshot cap / 64 KiB = at most 131072 SHA-256
	// digests, 4 MiB of index memory and one 64 KiB verified page cache.
	planBlockBytes  int64 = 64 << 10
	vfsSnapshotName       = "verified-plan.sqlite"
)

// planSource ties the selected visible directory to an opened filesystem
// root. Even an absolute-directory substitution is not authorization to use
// new bytes. SQLite never receives this host path.
type planSource struct {
	dir      string
	root     *os.Root
	identity os.FileInfo
}

func openPlanSource(dir string) (*planSource, error) {
	dir, e := canonicalDir(dir, true)
	if e != nil {
		return nil, ErrSnapshotRequired
	}
	i, e := os.Lstat(dir)
	if e != nil || !privatePlanDir(i) {
		return nil, ErrSnapshotRequired
	}
	r, e := os.OpenRoot(dir)
	if e != nil {
		return nil, ErrSnapshotRequired
	}
	s := &planSource{dir: dir, root: r, identity: i}
	if e = s.verify(); e != nil {
		r.Close()
		return nil, e
	}
	return s, nil
}
func privatePlanDir(i os.FileInfo) bool {
	return i != nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0 && (runtime.GOOS == "windows" || i.Mode().Perm()&0077 == 0)
}
func (s *planSource) verify() error {
	pinned, e := s.root.Stat(".")
	if e != nil || !privatePlanDir(pinned) || !os.SameFile(pinned, s.identity) {
		return ErrSourceChanged
	}
	visible, e := os.Lstat(s.dir)
	if e != nil || !privatePlanDir(visible) || !os.SameFile(visible, pinned) {
		return ErrSourceChanged
	}
	return nil
}

// frozenSnapshot is a logical read-only freeze, not an extra plaintext copy:
// it pins one read-only descriptor and computes a whole-file digest and
// fixed-size block digests from the same bounded byte stream. SQLite can
// only see these authenticated bytes through a private read-only VFS.
type frozenSnapshot struct {
	ctx         context.Context
	f           *os.File
	initial     os.FileInfo
	size        int64
	digest      [sha256.Size]byte
	blocks      [][sha256.Size]byte
	mu          sync.Mutex
	cachedIndex int64
	cache       []byte
	changed     atomic.Bool
}

func freezeSnapshot(ctx context.Context, s *planSource) (*frozenSnapshot, error) {
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	initial, e := snapshotFile(s.root)
	if e != nil {
		return nil, e
	}
	f, e := openRegular(s.root, BackupFilename)
	if e != nil {
		return nil, ErrSourceChanged
	}
	fail := func(e error) (*frozenSnapshot, error) { f.Close(); return nil, e }
	actual, e := f.Stat()
	if e != nil || !unchanged(initial, actual) {
		return fail(ErrSourceChanged)
	}
	size := initial.Size()
	if size < 100 || size > maxCohortBytes {
		return fail(ErrSnapshotRequired)
	}
	count := (size + planBlockBytes - 1) / planBlockBytes
	frozen := &frozenSnapshot{ctx: ctx, f: f, initial: actual, size: size, blocks: make([][sha256.Size]byte, count), cachedIndex: -1, cache: make([]byte, planBlockBytes)}
	// On any capture failure, close the held descriptor and release the
	// bounded raw block buffer too; source data is never persisted elsewhere.
	fail = func(e error) (*frozenSnapshot, error) { _ = frozen.Close(); return nil, e }
	h := sha256.New()
	for idx := int64(0); idx < count; idx++ {
		if e = ctx.Err(); e != nil {
			return fail(e)
		}
		offset := idx * planBlockBytes
		block := frozen.cache[:min(planBlockBytes, size-offset)]
		n, e := f.ReadAt(block, offset)
		if n != len(block) || (e != nil && e != io.EOF) {
			return fail(ErrSourceChanged)
		}
		if idx == 0 {
			// Verify the header of the exact pinned bytes, not merely
			// the earlier path preflight.
			if string(block[:16]) != "SQLite format 3\x00" {
				return fail(ErrIntegrity)
			}
			if block[18] != 1 || block[19] != 1 {
				return fail(ErrSnapshotRequired)
			}
		}
		frozen.blocks[idx] = sha256.Sum256(block)
		_, _ = h.Write(block)
	}
	copy(frozen.digest[:], h.Sum(nil))
	clear(frozen.cache)
	if e = frozen.verifySource(ctx, s); e != nil {
		return fail(e)
	}
	return frozen, nil
}
func (f *frozenSnapshot) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	clear(f.cache)
	f.cache = nil
	if f.f != nil {
		e := f.f.Close()
		f.f = nil
		return e
	}
	return nil
}
func (f *frozenSnapshot) mismatch() error {
	f.changed.Store(true)
	return ErrSourceChanged
}
func (f *frozenSnapshot) verifySource(ctx context.Context, s *planSource) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	if f.changed.Load() {
		return ErrSourceChanged
	}
	if e := s.verify(); e != nil {
		return ErrSourceChanged
	}
	i, e := snapshotFile(s.root)
	if e != nil || !unchanged(f.initial, i) {
		return ErrSourceChanged
	}
	held, e := f.f.Stat()
	if e != nil || !unchanged(f.initial, held) {
		return ErrSourceChanged
	}
	current, e := hashFile(ctx, s.root, BackupFilename, f.initial, nil)
	if e != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrSourceChanged
	}
	if current != f.digest {
		return ErrSourceChanged
	}
	final, e := snapshotFile(s.root)
	if e != nil || !unchanged(f.initial, final) {
		return ErrSourceChanged
	}
	held, e = f.f.Stat()
	if e != nil || !unchanged(f.initial, held) || s.verify() != nil {
		return ErrSourceChanged
	}
	return nil
}

// ReadAt serves only bytes matching the frozen block digest. A changed
// physical block never reaches SQLite, even if the writer restores its old
// size/mtime before the final whole-file verification. A cached prior block
// is itself the authenticated original data, not a newer disk read.
func (f *frozenSnapshot) ReadAt(p []byte, off int64) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if e := f.ctx.Err(); e != nil {
		return 0, e
	}
	if f.f == nil || f.changed.Load() {
		return 0, ErrSourceChanged
	}
	if off < 0 {
		return 0, ErrIntegrity
	}
	if len(p) == 0 {
		return 0, nil
	}
	var read int
	for len(p) > 0 && off < f.size {
		if e := f.ctx.Err(); e != nil {
			return read, e
		}
		idx := off / planBlockBytes
		start := idx * planBlockBytes
		n := min(planBlockBytes, f.size-start)
		if f.cachedIndex != idx {
			block := f.cache[:n]
			got, e := f.f.ReadAt(block, start)
			if got != len(block) || (e != nil && e != io.EOF) || sha256.Sum256(block) != f.blocks[idx] {
				clear(f.cache)
				return read, f.mismatch()
			}
			f.cachedIndex = idx
		}
		inBlock := off - start
		copied := copy(p, f.cache[inBlock:n])
		p = p[copied:]
		read += copied
		off += int64(copied)
	}
	if len(p) > 0 {
		return read, io.EOF
	}
	return read, nil
}

// The VFS resolves exactly one synthetic relative filename by serving a
// SectionReader on the authenticated descriptor. SQLite sidecar or other
// path probes get fs.ErrNotExist; there is no mapping to host paths.
type frozenFile struct {
	*io.SectionReader
	info os.FileInfo
}

func (f *frozenFile) Stat() (fs.FileInfo, error) { return f.info, nil }
func (f *frozenFile) Close() error               { return nil }
func (f *frozenSnapshot) Open(name string) (fs.File, error) {
	if name != vfsSnapshotName {
		return nil, fs.ErrNotExist
	}
	if e := f.ctx.Err(); e != nil {
		return nil, e
	}
	return &frozenFile{SectionReader: io.NewSectionReader(f, 0, f.size), info: f.initial}, nil
}

// A separate registration per frozen descriptor. DB closure must precede
// VFS unregistration; the outer caller holds the descriptor until both exit.
func openFrozenSQLite(ctx context.Context, f *frozenSnapshot) (*sql.DB, *vfs.FS, error) {
	name, reg, e := vfs.New(f)
	if e != nil {
		return nil, nil, ErrBackup
	}
	db, e := sql.Open("sqlite", "file:"+vfsSnapshotName+"?vfs="+name+"&mode=ro")
	if e != nil {
		_ = reg.Close()
		return nil, nil, ErrBackup
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if _, e = db.ExecContext(ctx, "PRAGMA trusted_schema=OFF"); e != nil {
		_ = db.Close()
		_ = reg.Close()
		return nil, nil, sqlFailure(ctx, ErrBackup)
	}
	return db, reg, nil
}
