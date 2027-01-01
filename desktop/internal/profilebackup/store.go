package profilebackup

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

const rootName = "browser-backups-v1"
const snapshotDir = "snapshots"
const restoreDir = "restore-stages"
const metadataFile = "manifest.json"

type Store struct {
	db                                      *profiledb.Store
	dir                                     string
	parentID, rootID, snapshotsID, stagesID os.FileInfo
	gate                                    chan struct{}
	storageLimit                            int64
	available                               func(string) (int64, error)
	commitSync                              func(*os.Root, string) error
}

func New(db *profiledb.Store) (*Store, error) {
	if db == nil {
		return nil, ErrInvalid
	}
	if _, e := db.ListProfiles(); e != nil {
		return nil, e
	}
	parent := filepath.Dir(db.DataRoot())
	p, e := os.OpenRoot(parent)
	if e != nil {
		return nil, e
	}
	defer p.Close()
	if e = checkVisibleParent(parent, p); e != nil {
		return nil, e
	}
	if e = p.Mkdir(rootName, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return nil, e
	}
	if e = syncDir(p, "."); e != nil {
		return nil, e
	}
	dir := filepath.Join(parent, rootName)
	s := &Store{db: db, dir: dir, gate: make(chan struct{}, 1), storageLimit: maxStore, available: freeBytes, commitSync: syncDir}
	r, e := openChild(p, rootName)
	if e != nil {
		return nil, e
	}
	defer r.Close()
	for _, name := range []string{snapshotDir, restoreDir} {
		if e = r.Mkdir(name, 0700); e != nil && !errors.Is(e, os.ErrExist) {
			return nil, e
		}
		if e = checkDir(r, name); e != nil {
			return nil, e
		}
	}
	if e = syncDir(r, "."); e != nil {
		return nil, e
	}
	if e = checkVisibleParent(parent, p); e != nil {
		return nil, e
	}
	if e = sameChild(p, rootName, r); e != nil {
		return nil, e
	}
	if s.parentID, e = p.Stat("."); e != nil {
		return nil, e
	}
	if s.rootID, e = r.Stat("."); e != nil {
		return nil, e
	}
	if s.snapshotsID, e = r.Lstat(snapshotDir); e != nil {
		return nil, e
	}
	if s.stagesID, e = r.Lstat(restoreDir); e != nil {
		return nil, e
	}
	return s, nil
}
func checkDir(root *os.Root, name string) error {
	fi, e := root.Lstat(name)
	if e != nil {
		return e
	}
	if !privateDirectory(fi) {
		return ErrUnsafe
	}
	rootInfo, e := root.Stat(".")
	if e != nil {
		return e
	}
	if !sameFilesystem(rootInfo, fi) {
		return ErrUnsafe
	}
	return nil
}
func (s *Store) acquire(ctx context.Context) (*lockedStore, func(), error) {
	select {
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	case s.gate <- struct{}{}:
	}
	release := func() { <-s.gate }
	g := &lockedStore{store: s}
	fail := func(e error) (*lockedStore, func(), error) { g.close(); release(); return nil, nil, e }
	if e := ctx.Err(); e != nil {
		return fail(e)
	}
	var e error
	if g.parent, e = os.OpenRoot(filepath.Dir(s.dir)); e != nil {
		return fail(e)
	}
	if e = checkVisibleParent(filepath.Dir(s.dir), g.parent); e != nil {
		return fail(e)
	}
	if g.Root, e = openChild(g.parent, rootName); e != nil {
		return fail(e)
	}
	if g.snapshots, e = openChild(g.Root, snapshotDir); e != nil {
		return fail(e)
	}
	if g.stages, e = openChild(g.Root, restoreDir); e != nil {
		return fail(e)
	}
	for _, item := range []struct {
		root   *os.Root
		expect os.FileInfo
	}{
		{g.parent, s.parentID}, {g.Root, s.rootID}, {g.snapshots, s.snapshotsID}, {g.stages, s.stagesID},
	} {
		info, e := item.root.Stat(".")
		if e != nil || item.expect == nil || !os.SameFile(info, item.expect) {
			return fail(ErrUnsafe)
		}
	}
	r := g.Root
	fi, e := r.Lstat(".store.lock")
	if e == nil && (!fi.Mode().IsRegular() || (runtime.GOOS != "windows" && fi.Mode().Perm()&0077 != 0)) {
		return fail(ErrUnsafe)
	}
	if e != nil && !errors.Is(e, os.ErrNotExist) {
		return fail(e)
	}
	f, e := openStoreLock(r, ".store.lock")
	if e != nil {
		return fail(e)
	}
	g.lock = f
	if e = g.validate(); e != nil {
		return fail(e)
	}
	if e = lock(f); e != nil {
		return fail(fmt.Errorf("backup store already in use: %w", e))
	}
	if e = g.validate(); e != nil {
		return fail(e)
	}
	return g, func() { g.close(); release() }, nil
}
func (s *Store) profile(id string, revision uint64) (profiledb.Profile, string, error) {
	if !identifier.MatchString(id) || revision == 0 {
		return profiledb.Profile{}, "", ErrInvalid
	}
	p, e := s.db.GetProfile(id)
	if e != nil {
		return p, "", e
	}
	if p.Revision != revision {
		return p, "", profiledb.ErrStale
	}
	if p.Archived {
		return p, "", profiledb.ErrProfileArchived
	}
	dir, e := s.db.PrepareDataDir(id, revision)
	return p, dir, e
}
func (s *Store) stopped(id string, revision uint64) (profiledb.Profile, *processes.StoppedDataLease, error) {
	p, dir, e := s.profile(id, revision)
	if e != nil {
		return p, nil, e
	}
	lease, e := processes.AcquireStoppedDataLease(s.db.DataRoot(), dir)
	if e != nil {
		return p, nil, e
	}
	if e = s.db.CheckDataDirIdentity(id, revision, lease.Root()); e != nil {
		_ = lease.Close()
		return p, nil, e
	}
	return p, lease, nil
}
func uniqueStage(r *os.Root) (id, name string, err error) {
	for range 16 {
		var b [16]byte
		if _, err = rand.Read(b[:]); err != nil {
			return "", "", err
		}
		id = hex.EncodeToString(b[:])
		if _, e := r.Lstat(id); e == nil {
			continue
		} else if !errors.Is(e, os.ErrNotExist) {
			return "", "", e
		}
		name = ".stage-" + id
		if err = r.Mkdir(name, 0700); err == nil {
			return id, name, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", "", err
		}
	}
	return "", "", errors.New("cannot allocate backup ID")
}
func checkCapacity(ctx context.Context, s *Store, r *lockedStore, info treeInfo) error {
	if e := r.validate(); e != nil {
		return e
	}
	occupied, e := usage(ctx, r.Root, s.storageLimit)
	if e != nil {
		return e
	}
	estimated := info.Bytes + int64(info.Entries+16)*allocationOverhead
	if estimated > s.storageLimit-occupied {
		return ErrCapacity
	}
	free, e := s.available(s.dir)
	if e != nil {
		return e
	}
	if free < estimated+freeReserve {
		return ErrCapacity
	}
	return r.validate()
}
func writeMeta(r *os.Root, value any) error {
	f, e := r.OpenFile(metadataFile, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	e = json.NewEncoder(f).Encode(value)
	if e == nil {
		e = f.Sync()
	}
	return errors.Join(e, f.Close())
}
func readMeta(r *os.Root, value any) error {
	fi, e := r.Lstat(metadataFile)
	if e != nil {
		return e
	}
	if !fi.Mode().IsRegular() || (runtime.GOOS != "windows" && fi.Mode().Perm()&0077 != 0) {
		return ErrUnsafe
	}
	f, e := openRegular(r, metadataFile)
	if e != nil {
		return e
	}
	defer f.Close()
	opened, e := f.Stat()
	base, h := r.Stat(".")
	if e != nil || h != nil || !opened.Mode().IsRegular() || !os.SameFile(opened, fi) || !sameFilesystem(base, opened) || !noExtraLinks(f) {
		return ErrUnsafe
	}
	b, e := io.ReadAll(io.LimitReader(f, 65537))
	if e != nil {
		return e
	}
	if len(b) > 65536 {
		return ErrIntegrity
	}
	after, e := f.Stat()
	visible, h := r.Lstat(metadataFile)
	if e != nil || h != nil || !os.SameFile(fi, after) || !os.SameFile(fi, visible) || fi.Size() != after.Size() || fi.Size() != visible.Size() || fi.Mode() != after.Mode() || fi.Mode() != visible.Mode() || !fi.ModTime().Equal(after.ModTime()) || !fi.ModTime().Equal(visible.ModTime()) || !noExtraLinks(f) {
		return ErrChanged
	}
	if e = json.Unmarshal(b, value); e != nil {
		return ErrIntegrity
	}
	return nil
}
func stagePayload(r *os.Root, stage string) (*os.Root, *os.Root, error) {
	stageRoot, e := openChild(r, stage)
	if e != nil {
		return nil, nil, e
	}
	if e = stageRoot.Mkdir("payload", 0700); e != nil {
		_ = stageRoot.Close()
		return nil, nil, e
	}
	dest, e := openChild(stageRoot, "payload")
	if e != nil {
		_ = stageRoot.Close()
		return nil, nil, e
	}
	return stageRoot, dest, nil
}
func verifyMeta(r *os.Root, expected any) error {
	switch m := expected.(type) {
	case Manifest:
		var actual Manifest
		if e := readMeta(r, &actual); e != nil {
			return e
		}
		if !actual.valid() || actual != m {
			return ErrIntegrity
		}
	case StagedRestore:
		var actual StagedRestore
		if e := readMeta(r, &actual); e != nil {
			return e
		}
		if !actual.valid() || actual != m {
			return ErrIntegrity
		}
	default:
		return ErrInvalid
	}
	return nil
}

func (s *Store) publish(ctx context.Context, g *lockedStore, stage, collection, id string, identity, payloadID os.FileInfo, manifest any) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	r, e := g.collection(collection)
	if e != nil {
		return e
	}
	check := func(name string) error {
		if e := g.validate(); e != nil {
			return e
		}
		copy, e := openChild(r, name)
		if e != nil {
			return e
		}
		defer copy.Close()
		actual, e := copy.Stat(".")
		if e != nil || !os.SameFile(identity, actual) {
			return ErrUnsafe
		}
		payload, e := openChild(copy, "payload")
		if e != nil {
			return e
		}
		defer payload.Close()
		actual, e = payload.Stat(".")
		if e != nil || !os.SameFile(payloadID, actual) {
			return ErrUnsafe
		}
		if e = verifyMeta(copy, manifest); e != nil {
			return e
		}
		if e = sameChild(copy, "payload", payload); e != nil {
			return e
		}
		if e = sameChild(r, name, copy); e != nil {
			return e
		}
		return g.validate()
	}
	if e = check(stage); e != nil {
		return e
	}
	if _, e := r.Lstat(id); e == nil {
		return ErrInvalid
	} else if !errors.Is(e, os.ErrNotExist) {
		return e
	}
	if e = ctx.Err(); e != nil {
		return e
	}
	renameErr := r.Rename(stage, id)
	if renameErr != nil {
		// Distinguish a verified untouched stage from an uncertain rename.
		// A matching target with no stage is visibly published, even when the
		// underlying rename reported an error. Never delete ambiguous names.
		_, targetErr := r.Lstat(id)
		if errors.Is(targetErr, os.ErrNotExist) && check(stage) == nil {
			return renameErr
		}
		_, stageErr := r.Lstat(stage)
		if !errors.Is(stageErr, os.ErrNotExist) || check(id) != nil {
			return ErrPublicationUnconfirmed
		}
	}
	// Once rename returns success we must never call a failed identity/receipt
	// reconciliation an ordinary pre-publication failure or delete either name.
	flushErr := s.commitSync(r, ".")
	if e = check(id); e != nil {
		return ErrPublicationUnconfirmed
	}
	if flushErr != nil || renameErr != nil {
		return ErrDurabilityUncertain
	}
	return nil
}

// Create snapshots the exact persisted profile revision. It holds the same
// cross-process lease as Start throughout source hashing and copy publication.
// The caller's business-operation lock must also span any subsequent metadata
// mutation; this method never mutates profile metadata itself.
func (s *Store) Create(ctx context.Context, id string, revision uint64) (Manifest, error) {
	var result Manifest
	err := s.WithStopped(ctx, id, revision, func(tx *Stopped) error { var e error; result, e = tx.Snapshot(); return e })
	return result, err
}
func (tx *Stopped) Snapshot() (Manifest, error) {
	if e := tx.checkCurrent(); e != nil {
		return Manifest{}, e
	}
	s, root, source, profile, ctx := tx.store, tx.root, tx.source, tx.profile, tx.ctx
	before, e := walk(ctx, source, nil, true)
	if e != nil {
		return Manifest{}, e
	}
	if e = checkCapacity(ctx, s, root, before); e != nil {
		return Manifest{}, e
	}
	collection, e := root.collection(snapshotDir)
	if e != nil {
		return Manifest{}, e
	}
	bid, stage, e := uniqueStage(collection)
	if e != nil {
		return Manifest{}, e
	}
	// Retain an interrupted/ambiguous stage; never recursively remove a name
	// which may have been replaced. Quota accounting includes these artifacts.
	staged, dest, e := stagePayload(collection, stage)
	if e != nil {
		return Manifest{}, e
	}
	defer staged.Close()
	defer dest.Close()
	copied, e := walk(ctx, source, dest, true)
	if e != nil {
		return Manifest{}, e
	}
	if before != copied {
		return Manifest{}, ErrChanged
	}
	after, e := walk(ctx, source, nil, true)
	if e != nil {
		return Manifest{}, e
	}
	if before != after {
		return Manifest{}, ErrChanged
	}
	stored, e := walk(ctx, dest, nil, false)
	if e != nil {
		return Manifest{}, e
	}
	if before != stored {
		return Manifest{}, ErrIntegrity
	}
	if e = tx.checkCurrent(); e != nil {
		return Manifest{}, e
	}
	m := Manifest{Schema: schema, ID: bid, ProfileID: profile.ID, DataDirID: profile.DataDirID, Revision: profile.Revision, Family: profile.Family, Version: profile.Version, KernelDigest: profile.KernelDigest, PayloadSHA256: before.SHA256, Bytes: before.Bytes, Entries: before.Entries, CreatedAt: time.Now().UTC()}
	m.ManifestSHA256 = manifestHash(m)
	if !m.valid() {
		return Manifest{}, ErrInvalid
	}
	if e = writeMeta(staged, m); e != nil {
		return Manifest{}, e
	}
	if e = syncDir(staged, "."); e != nil {
		return Manifest{}, e
	}
	stageID, e := staged.Stat(".")
	if e != nil {
		return Manifest{}, e
	}
	payloadID, e := dest.Stat(".")
	if e != nil {
		return Manifest{}, e
	}
	if e = sameChild(staged, "payload", dest); e != nil {
		return Manifest{}, e
	}
	if e = sameChild(collection, stage, staged); e != nil {
		return Manifest{}, e
	}
	if e = errors.Join(dest.Close(), staged.Close()); e != nil {
		return Manifest{}, e
	}
	if e = tx.checkCurrent(); e != nil {
		return Manifest{}, e
	}
	if e = s.publish(ctx, root, stage, snapshotDir, bid, stageID, payloadID, m); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Manifest{}, e
	}
	// Check identity after the atomic publication even if the request was
	// canceled afterward; do not downgrade a known published receipt merely
	// because its caller stopped waiting.
	if h := tx.checkIdentity(); h != nil {
		return Manifest{}, ErrPublicationUnconfirmed
	}
	if e == nil {
		tx.lastSnapshot = m
	}
	return m, e
}
func match(m Manifest, info treeInfo) bool {
	return m.PayloadSHA256 == info.SHA256 && m.Bytes == info.Bytes && m.Entries == info.Entries
}
func openCopy(g *lockedStore, parent, id string) (*openedCopy, error) {
	if !identifier.MatchString(id) {
		return nil, ErrInvalid
	}
	r, e := g.collection(parent)
	if e != nil {
		return nil, e
	}
	directory, e := openChild(r, id)
	if e != nil {
		return nil, e
	}
	payload, e := openChild(directory, "payload")
	if e != nil {
		_ = directory.Close()
		return nil, e
	}
	c := &openedCopy{guard: g, parent: r, directory: directory, payload: payload, id: id}
	if e = c.validate(); e != nil {
		c.close()
		return nil, e
	}
	return c, nil
}
func snapshot(r *lockedStore, id string) (Manifest, *openedCopy, error) {
	copied, e := openCopy(r, snapshotDir, id)
	if e != nil {
		return Manifest{}, nil, e
	}
	var m Manifest
	if e = readMeta(copied.directory, &m); e != nil {
		copied.close()
		return Manifest{}, nil, e
	}
	if !m.valid() || m.ID != id {
		copied.close()
		return Manifest{}, nil, ErrIntegrity
	}
	if e = copied.validate(); e != nil {
		copied.close()
		return Manifest{}, nil, e
	}
	return m, copied, nil
}
func (s *Store) Verify(ctx context.Context, id string) (Manifest, error) {
	root, release, e := s.acquire(ctx)
	if e != nil {
		return Manifest{}, e
	}
	defer release()
	m, copied, e := snapshot(root, id)
	if e != nil {
		return Manifest{}, e
	}
	defer copied.close()
	if e = copied.verify(ctx, m, m); e != nil {
		return Manifest{}, e
	}
	return m, nil
}

// StageRestore verifies the backup and copies it into a new private staging
// generation. It requires the same profile ID, data directory and family,
// but never writes to the current live directory or changes its pin.
func (s *Store) StageRestore(ctx context.Context, backupID, id string, revision uint64) (StagedRestore, error) {
	var result StagedRestore
	err := s.WithStopped(ctx, id, revision, func(tx *Stopped) error { var e error; result, e = tx.stageRestore(backupID, false, nil); return e })
	return result, err
}
func (tx *Stopped) stageRestore(backupID string, historical bool, expected *Manifest) (StagedRestore, error) {
	if e := tx.checkCurrent(); e != nil {
		return StagedRestore{}, e
	}
	s, root, profile, ctx := tx.store, tx.root, tx.profile, tx.ctx
	revision := profile.Revision
	m, source, e := snapshot(root, backupID)
	if e != nil {
		return StagedRestore{}, e
	}
	defer source.close()
	if (expected != nil && m != *expected) || m.ProfileID != profile.ID || m.Family != profile.Family || (!historical && m.DataDirID != profile.DataDirID) || (historical && m.Revision >= profile.Revision) {
		return StagedRestore{}, ErrInvalid
	}
	info, e := walk(ctx, source.payload, nil, false)
	if e != nil {
		return StagedRestore{}, e
	}
	if !match(m, info) {
		return StagedRestore{}, ErrIntegrity
	}
	if e = checkCapacity(ctx, s, root, info); e != nil {
		return StagedRestore{}, e
	}
	collection, e := root.collection(restoreDir)
	if e != nil {
		return StagedRestore{}, e
	}
	sid, stage, e := uniqueStage(collection)
	if e != nil {
		return StagedRestore{}, e
	}
	staged, dest, e := stagePayload(collection, stage)
	if e != nil {
		return StagedRestore{}, e
	}
	defer staged.Close()
	defer dest.Close()
	copied, e := walk(ctx, source.payload, dest, false)
	if e != nil {
		return StagedRestore{}, e
	}
	if !match(m, copied) {
		return StagedRestore{}, ErrIntegrity
	}
	stored, e := walk(ctx, dest, nil, false)
	if e != nil {
		return StagedRestore{}, e
	}
	if !match(m, stored) {
		return StagedRestore{}, ErrIntegrity
	}
	if e = source.validate(); e != nil {
		return StagedRestore{}, e
	}
	if e = verifyMeta(source.directory, m); e != nil {
		return StagedRestore{}, e
	}
	if e = tx.checkCurrent(); e != nil {
		return StagedRestore{}, e
	}
	restored := StagedRestore{Schema: schema, ID: sid, Backup: m, TargetRevision: revision, CreatedAt: time.Now().UTC()}
	restored.ManifestSHA256 = restoreHash(restored)
	if e = writeMeta(staged, restored); e != nil {
		return StagedRestore{}, e
	}
	if e = syncDir(staged, "."); e != nil {
		return StagedRestore{}, e
	}
	stageID, e := staged.Stat(".")
	if e != nil {
		return StagedRestore{}, e
	}
	payloadID, e := dest.Stat(".")
	if e != nil {
		return StagedRestore{}, e
	}
	if e = sameChild(staged, "payload", dest); e != nil {
		return StagedRestore{}, e
	}
	if e = sameChild(collection, stage, staged); e != nil {
		return StagedRestore{}, e
	}
	if e = errors.Join(dest.Close(), staged.Close()); e != nil {
		return StagedRestore{}, e
	}
	if e = tx.checkCurrent(); e != nil {
		return StagedRestore{}, e
	}
	if e = s.publish(ctx, root, stage, restoreDir, sid, stageID, payloadID, restored); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return StagedRestore{}, e
	}
	if h := tx.checkIdentity(); h != nil {
		return StagedRestore{}, ErrPublicationUnconfirmed
	}
	return restored, e
}

// VerifyStaged is a read-only check; success is not authorization to replace
// data, and the advertised target revision can become stale before a future swap.
func (s *Store) VerifyStaged(ctx context.Context, id string) (StagedRestore, error) {
	root, release, e := s.acquire(ctx)
	if e != nil {
		return StagedRestore{}, e
	}
	defer release()
	copied, e := openCopy(root, restoreDir, id)
	if e != nil {
		return StagedRestore{}, e
	}
	defer copied.close()
	var m StagedRestore
	if e = readMeta(copied.directory, &m); e != nil {
		return StagedRestore{}, e
	}
	if !m.valid() || m.ID != id {
		return StagedRestore{}, ErrIntegrity
	}
	if e = copied.verify(ctx, m.Backup, m); e != nil {
		return StagedRestore{}, e
	}
	return m, nil
}
