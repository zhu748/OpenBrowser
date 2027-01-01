package legacymigration

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"net/url"
	"os"
	"sync"

	"modernc.org/sqlite"
	lib "modernc.org/sqlite/lib"
	"modernc.org/sqlite/vfs"
)

// The initial interactive-sized backup backend intentionally has a stricter
// limit than the existing read-only planner. A WAL checkpoint can grow its
// main file; the VFS bounds each object, all live scratch allocation and the
// number of scratch files, including logically deleted but still open ones.
const (
	maxBackupInputBytes   int64 = 128 << 20
	maxBackupScratchBytes int64 = 4 * maxBackupInputBytes
	maxBackupScratchFiles       = 12
	backupVFSMain               = "source.sqlite"
	backupVFSOutput             = "snapshot.sqlite"
)

var ErrBackupCapacity = errors.New("offline SQLite backup exceeds the bounded snapshot size or scratch allocation")

// The driver-supplied writable VFS is registered only for this operation.
// All logical names map to unlinked/private scratch descriptors. SQLite
// receives no host path, no source descriptor, and no caller-supplied SQL.
// The SHM index is not copied; SQLite supports WAL under exclusive locking.
// No external registration or process opens these same anonymous objects.
type backupScratch struct {
	file            *os.File
	size            int64
	refs            int
	retired, closed bool
}

type backupVFS struct {
	ctx   context.Context
	root  *os.Root
	mu    sync.Mutex
	files map[string]*backupScratch
	all   []*backupScratch
	total int64
	count int
	fault error
}

func newBackupVFS(ctx context.Context, root *os.Root) *backupVFS {
	return &backupVFS{ctx: ctx, root: root, files: map[string]*backupScratch{}}
}

func backupVFSKind(name string) vfs.OpenFlag {
	switch name {
	case backupVFSMain, backupVFSOutput:
		return vfs.OpenMainDB
	case backupVFSMain + "-wal", backupVFSOutput + "-wal":
		return vfs.OpenWAL
	case backupVFSMain + "-journal", backupVFSOutput + "-journal":
		return vfs.OpenMainJournal
	default:
		return 0
	}
}

func (v *backupVFS) fail(e error) error {
	if v.fault == nil {
		v.fault = e
	}
	return e
}
func (v *backupVFS) check() error {
	if e := v.ctx.Err(); e != nil {
		return e
	}
	return v.fault
}

// A new descriptor is exclusively created relative to the already-open
// private destination and removed before storing any SQLite bytes. On
// Windows the OS may defer final deletion until its handle closes. A failed
// unlink never falls back to handing a visible path to SQLite.
func (v *backupVFS) allocate() (*backupScratch, error) {
	if v.count >= maxBackupScratchFiles || len(v.all) >= maxBackupScratchFiles {
		return nil, v.fail(ErrBackupCapacity)
	}
	name := ".legacy-scratch-" + rand.Text()
	f, e := v.root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		return nil, v.fail(ErrBackup)
	}
	fi, e := f.Stat()
	named, nerr := v.root.Lstat(name)
	if e != nil || nerr != nil || !fi.Mode().IsRegular() || !named.Mode().IsRegular() || !os.SameFile(fi, named) || !backupPrivateFile(f) {
		_ = f.Close()
		return nil, v.fail(ErrDestination)
	}
	if e := v.root.Remove(name); e != nil {
		_ = f.Close()
		return nil, v.fail(ErrDestination)
	}
	obj := &backupScratch{file: f}
	v.all = append(v.all, obj)
	v.count++
	return obj, nil
}

func (v *backupVFS) addSeed(name string, size int64, copyTo func(io.Writer) ([32]byte, error)) ([32]byte, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	var sum [32]byte
	if e := v.check(); e != nil {
		return sum, e
	}
	if backupVFSKind(name) == 0 || v.files[name] != nil || size < 0 || size > maxBackupInputBytes || size > maxBackupScratchBytes-v.total {
		return sum, v.fail(ErrBackupCapacity)
	}
	o, e := v.allocate()
	if e != nil {
		return sum, e
	}
	if copyTo != nil {
		sum, e = copyTo(o.file)
		if e != nil {
			return sum, v.fail(e)
		}
	}
	if e = o.file.Sync(); e != nil {
		return sum, v.fail(ErrBackup)
	}
	fi, e := o.file.Stat()
	if e != nil || !fi.Mode().IsRegular() || fi.Size() != size {
		return sum, v.fail(ErrIntegrity)
	}
	if copyTo != nil {
		actual, e := digestBackupFile(v.ctx, o.file, size)
		if e != nil || actual != sum {
			return sum, v.fail(ErrIntegrity)
		}
	}
	o.size = size
	v.total += size
	v.files[name] = o
	return sum, nil
}

func (v *backupVFS) FullPathname(name string) (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if e := v.check(); e != nil {
		return "", e
	}
	if name != backupVFSMain && name != backupVFSOutput {
		return "", v.fail(ErrBackup)
	}
	return name, nil
}
func (v *backupVFS) Access(name string, flags vfs.AccessFlag) (bool, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if e := v.check(); e != nil {
		return false, e
	}
	if backupVFSKind(name) == 0 || (flags != vfs.AccessExists && flags != vfs.AccessRead && flags != vfs.AccessReadWrite) {
		return false, v.fail(ErrBackup)
	}
	return v.files[name] != nil, nil
}
func (v *backupVFS) Open(name string, flags vfs.OpenFlag) (vfs.File, vfs.OpenFlag, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if e := v.check(); e != nil {
		return nil, 0, e
	}
	kind := backupVFSKind(name)
	kindMask := vfs.OpenMainDB | vfs.OpenMainJournal | vfs.OpenWAL | vfs.OpenSuperJournal
	access := flags & (vfs.OpenReadOnly | vfs.OpenReadWrite)
	if kind == 0 || flags&kindMask != kind || (access != vfs.OpenReadOnly && access != vfs.OpenReadWrite) ||
		(kind == vfs.OpenMainDB && flags&vfs.OpenDeleteOnClose != 0) {
		return nil, 0, v.fail(ErrBackup)
	}
	o := v.files[name]
	if o == nil {
		if flags&vfs.OpenCreate == 0 || kind == vfs.OpenMainDB {
			return nil, 0, fs.ErrNotExist
		}
		var e error
		o, e = v.allocate()
		if e != nil {
			return nil, 0, e
		}
		v.files[name] = o
	} else if flags&(vfs.OpenCreate|vfs.OpenExclusive) == (vfs.OpenCreate | vfs.OpenExclusive) {
		return nil, 0, fs.ErrExist
	}
	o.refs++
	return &backupVFSFile{v: v, obj: o, name: name, readOnly: access == vfs.OpenReadOnly, deleteOnClose: flags&vfs.OpenDeleteOnClose != 0}, access, nil
}
func (v *backupVFS) closeObject(o *backupScratch) error {
	if o.closed {
		return nil
	}
	o.closed = true
	v.total -= o.size
	v.count--
	if e := o.file.Close(); e != nil {
		return v.fail(ErrBackup)
	}
	return nil
}
func (v *backupVFS) retire(name string, o *backupScratch) error {
	if v.files[name] == o {
		delete(v.files, name)
	}
	o.retired = true
	if o.refs == 0 {
		return v.closeObject(o)
	}
	return nil
}
func (v *backupVFS) Delete(name string, _ bool) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if e := v.check(); e != nil {
		return e
	}
	kind := backupVFSKind(name)
	if kind != vfs.OpenWAL && kind != vfs.OpenMainJournal {
		return v.fail(ErrBackup)
	}
	o := v.files[name]
	if o == nil {
		return fs.ErrNotExist
	}
	// SQLite only removes the logical sidecar in the ephemeral VFS. There
	// is no disk pathname to rename/remove or sync to preserve recovery.
	return v.retire(name, o)
}

func (v *backupVFS) finish() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	var result error
	for _, o := range v.all {
		if o.refs != 0 {
			result = errors.Join(result, ErrBackup)
			continue
		}
		result = errors.Join(result, v.closeObject(o))
	}
	return result
}

func (v *backupVFS) output() (*backupScratch, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if e := v.check(); e != nil {
		return nil, e
	}
	for _, o := range v.all {
		if o.refs != 0 {
			return nil, ErrBackup
		}
	}
	for name := range v.files {
		if name == backupVFSOutput+"-wal" || name == backupVFSOutput+"-journal" {
			return nil, ErrBackup
		}
	}
	o := v.files[backupVFSOutput]
	if o == nil || o.closed || o.size < 100 || o.size > maxBackupInputBytes {
		return nil, ErrIntegrity
	}
	return o, nil
}

type backupVFSFile struct {
	v             *backupVFS
	obj           *backupScratch
	name          string
	readOnly      bool
	deleteOnClose bool
	closed        bool
}

func (f *backupVFSFile) ready() error {
	if e := f.v.check(); e != nil {
		return e
	}
	if f.closed || f.obj.closed {
		return f.v.fail(ErrBackup)
	}
	actual, e := f.obj.file.Stat()
	if e != nil || actual.Size() != f.obj.size || !actual.Mode().IsRegular() {
		return f.v.fail(ErrIntegrity)
	}
	return nil
}
func (f *backupVFSFile) ReadAt(b []byte, off int64) (int, error) {
	f.v.mu.Lock()
	defer f.v.mu.Unlock()
	if e := f.ready(); e != nil {
		return 0, e
	}
	if off < 0 || off > maxBackupInputBytes || int64(len(b)) > maxBackupInputBytes-off {
		return 0, f.v.fail(ErrBackupCapacity)
	}
	return f.obj.file.ReadAt(b, off)
}
func (f *backupVFSFile) grow(size int64) error {
	if size < 0 || size > maxBackupInputBytes || size-f.obj.size > maxBackupScratchBytes-f.v.total {
		return f.v.fail(ErrBackupCapacity)
	}
	return nil
}
func (f *backupVFSFile) WriteAt(b []byte, off int64) (int, error) {
	f.v.mu.Lock()
	defer f.v.mu.Unlock()
	if e := f.ready(); e != nil {
		return 0, e
	}
	if f.readOnly {
		return 0, f.v.fail(ErrBackup)
	}
	if len(b) == 0 {
		return 0, nil
	}
	if off < 0 || off > maxBackupInputBytes || int64(len(b)) > maxBackupInputBytes-off {
		return 0, f.v.fail(ErrBackupCapacity)
	}
	end := off + int64(len(b))
	if e := f.grow(end); e != nil {
		return 0, e
	}
	n, e := f.obj.file.WriteAt(b, off)
	if e != nil || n != len(b) {
		return n, f.v.fail(ErrBackup)
	}
	if end > f.obj.size {
		f.v.total += end - f.obj.size
		f.obj.size = end
	}
	return n, nil
}
func (f *backupVFSFile) Truncate(size int64) error {
	f.v.mu.Lock()
	defer f.v.mu.Unlock()
	if e := f.ready(); e != nil {
		return e
	}
	if f.readOnly {
		return f.v.fail(ErrBackup)
	}
	if e := f.grow(size); e != nil {
		return e
	}
	if e := f.obj.file.Truncate(size); e != nil {
		return f.v.fail(ErrBackup)
	}
	f.v.total += size - f.obj.size
	f.obj.size = size
	return nil
}
func (f *backupVFSFile) Sync(_ vfs.SyncFlag) error {
	f.v.mu.Lock()
	defer f.v.mu.Unlock()
	if e := f.ready(); e != nil {
		return e
	}
	if e := f.obj.file.Sync(); e != nil {
		return f.v.fail(ErrBackup)
	}
	return nil
}
func (f *backupVFSFile) Size() (int64, error) {
	f.v.mu.Lock()
	defer f.v.mu.Unlock()
	if e := f.ready(); e != nil {
		return 0, e
	}
	return f.obj.size, nil
}
func (f *backupVFSFile) Close() error {
	f.v.mu.Lock()
	defer f.v.mu.Unlock()
	if f.closed {
		return nil
	}
	f.closed = true
	f.obj.refs--
	if f.deleteOnClose {
		return f.v.retire(f.name, f.obj)
	}
	if f.obj.retired && f.obj.refs == 0 {
		return f.v.closeObject(f.obj)
	}
	return nil
}

func digestBackupFile(ctx context.Context, f *os.File, size int64) ([32]byte, error) {
	var sum [32]byte
	if size < 0 || size > maxBackupInputBytes {
		return sum, ErrBackupCapacity
	}
	before, e := f.Stat()
	if e != nil || !before.Mode().IsRegular() || before.Size() != size {
		return sum, ErrIntegrity
	}
	h := sha256.New()
	n, e := io.Copy(h, contextReader{ctx, io.NewSectionReader(f, 0, size)})
	if e != nil {
		return sum, e
	}
	after, e := f.Stat()
	if e != nil || !unchanged(before, after) || n != size {
		return sum, ErrIntegrity
	}
	copy(sum[:], h.Sum(nil))
	return sum, nil
}

// DSN contains fixed names and driver-generated VFS registration only. The
// exclusive locking pragma is applied before the first read of a WAL DB.
func backupVFSURI(registration, name string) string {
	q := url.Values{"mode": {"rw"}, "vfs": {registration}, "_pragma": {"locking_mode(EXCLUSIVE)", "trusted_schema(OFF)"}, "_defensive": {"1"}}
	return "file:" + name + "?" + q.Encode()
}

func openBackupVFSConn(ctx context.Context, registration, name string) (*sql.DB, *sql.Conn, error) {
	db, e := sql.Open("sqlite", backupVFSURI(registration, name))
	if e != nil {
		return nil, nil, ErrBackup
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	conn, e := db.Conn(ctx)
	if e != nil {
		_ = db.Close()
		return nil, nil, sqlFailure(ctx, ErrBackup)
	}
	fail := func(e error) (*sql.DB, *sql.Conn, error) {
		_ = conn.Close()
		_ = db.Close()
		return nil, nil, sqlFailure(ctx, e)
	}
	// Bound variable SQLite parser/record limits as well as cache size. The
	// SQL below is fixed and never taken from the database or renderer.
	for _, limit := range []struct{ id, value int }{
		{lib.SQLITE_LIMIT_LENGTH, 16 << 20}, {lib.SQLITE_LIMIT_SQL_LENGTH, 64 << 10},
		{lib.SQLITE_LIMIT_COLUMN, 256}, {lib.SQLITE_LIMIT_EXPR_DEPTH, 100},
		{lib.SQLITE_LIMIT_COMPOUND_SELECT, 16}, {lib.SQLITE_LIMIT_ATTACHED, 0},
	} {
		if _, e = sqlite.Limit(conn, limit.id, limit.value); e != nil {
			return fail(ErrBackup)
		}
	}
	for _, q := range []string{"PRAGMA cache_size=-8192", "PRAGMA temp_store=MEMORY"} {
		if _, e = conn.ExecContext(ctx, q); e != nil {
			return fail(ErrBackup)
		}
	}
	return db, conn, nil
}

func sqliteBackupExact(ctx context.Context, v *backupVFS, physicalWAL bool) (Report, error) {
	name, reg, e := vfs.Register(v)
	if e != nil {
		return Report{}, ErrBackup
	}
	defer reg.Close()
	src, conn, e := openBackupVFSConn(ctx, name, backupVFSMain)
	if e != nil {
		return Report{}, e
	}
	// The committed-WAL condition remains explicit. SQLite owns the page
	// recovery algorithm; never discard invalid/uncommitted physical frames.
	if physicalWAL {
		var busy, logged, done int64
		if e = conn.QueryRowContext(ctx, "PRAGMA wal_checkpoint(PASSIVE)").Scan(&busy, &logged, &done); e != nil || busy != 0 || logged <= 0 || logged != done {
			_ = conn.Close()
			_ = src.Close()
			return Report{}, sqlFailure(ctx, ErrIntegrity)
		}
	}
	e = conn.Raw(func(raw any) error {
		bc, ok := raw.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		})
		if !ok {
			return ErrBackup
		}
		b, e := bc.NewBackup(backupVFSURI(name, backupVFSOutput))
		if e != nil {
			return ErrBackup
		}
		for {
			if e = ctx.Err(); e != nil {
				_ = b.Finish()
				return e
			}
			more, e := b.Step(128)
			if e != nil {
				_ = b.Finish()
				return ErrBackup
			}
			if !more {
				return b.Finish()
			}
		}
	})
	if e = errors.Join(e, conn.Close(), src.Close()); e != nil {
		return Report{}, sqlFailure(ctx, ErrBackup)
	}
	out, outConn, e := openBackupVFSConn(ctx, name, backupVFSOutput)
	if e != nil {
		return Report{}, e
	}
	fail := func(e error) (Report, error) {
		_ = outConn.Close()
		_ = out.Close()
		return Report{}, sqlFailure(ctx, e)
	}
	var busy, logged, done int64
	if e = outConn.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logged, &done); e != nil || busy != 0 {
		return fail(ErrBackup)
	}
	var journal string
	if e = outConn.QueryRowContext(ctx, "PRAGMA journal_mode=DELETE").Scan(&journal); e != nil || journal != "delete" {
		return fail(ErrBackup)
	}
	if _, e = outConn.ExecContext(ctx, "PRAGMA query_only=ON"); e != nil {
		return fail(ErrBackup)
	}
	// Associate inspection with the exact output image after normalization.
	// The descriptor is private and SQLite is now query-only. Reject even
	// an unexpected write during the subsequent inspection/connection close.
	v.mu.Lock()
	sealed := v.files[backupVFSOutput]
	var inspectedHash [32]byte
	if sealed != nil {
		inspectedHash, e = digestBackupFile(ctx, sealed.file, sealed.size)
	} else {
		e = ErrIntegrity
	}
	v.mu.Unlock()
	if e != nil {
		return fail(e)
	}
	report, e := inspect(ctx, outConn)
	if e != nil {
		return fail(e)
	}
	if e = errors.Join(outConn.Close(), out.Close()); e != nil {
		return Report{}, ErrBackup
	}
	if e = reg.Close(); e != nil {
		return Report{}, ErrBackup
	}
	finished, e := v.output()
	if e != nil {
		return Report{}, e
	}
	finalHash, e := digestBackupFile(ctx, finished.file, finished.size)
	if e != nil || finalHash != inspectedHash || finished != sealed {
		return Report{}, sqlFailure(ctx, ErrIntegrity)
	}
	return report, nil
}
