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
	db           *profiledb.Store
	dir          string
	gate         chan struct{}
	storageLimit int64
	available    func(string) (int64, error)
	commitSync   func(*os.Root, string) error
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
	fi, e := p.Stat(".")
	if e != nil || !fi.IsDir() || (runtime.GOOS != "windows" && fi.Mode().Perm()&0022 != 0) {
		return nil, ErrUnsafe
	}
	if e = p.Mkdir(rootName, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return nil, e
	}
	if e = syncDir(p, "."); e != nil {
		return nil, e
	}
	dir := filepath.Join(parent, rootName)
	s := &Store{db: db, dir: dir, gate: make(chan struct{}, 1), storageLimit: maxStore, available: freeBytes, commitSync: syncDir}
	r, e := s.open()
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
func (s *Store) open() (*os.Root, error) {
	p, e := os.OpenRoot(filepath.Dir(s.dir))
	if e != nil {
		return nil, e
	}
	defer p.Close()
	if e = checkDir(p, rootName); e != nil {
		return nil, e
	}
	r, e := p.OpenRoot(rootName)
	if e != nil {
		return nil, e
	}
	return r, nil
}
func (s *Store) acquire(ctx context.Context) (*os.Root, func(), error) {
	select {
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	case s.gate <- struct{}{}:
	}
	release := func() { <-s.gate }
	r, e := s.open()
	if e != nil {
		release()
		return nil, nil, e
	}
	fail := func(e error) (*os.Root, func(), error) { _ = r.Close(); release(); return nil, nil, e }
	for _, name := range []string{snapshotDir, restoreDir} {
		if e = checkDir(r, name); e != nil {
			return fail(e)
		}
	}
	fi, e := r.Lstat(".store.lock")
	if e == nil && !fi.Mode().IsRegular() {
		return fail(ErrUnsafe)
	}
	if e != nil && !errors.Is(e, os.ErrNotExist) {
		return fail(e)
	}
	f, e := r.OpenFile(".store.lock", os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return fail(e)
	}
	after, e := r.Lstat(".store.lock")
	if e != nil || !after.Mode().IsRegular() {
		_ = f.Close()
		return fail(ErrUnsafe)
	}
	if info, e := f.Stat(); e != nil || !info.Mode().IsRegular() || !noExtraLinks(f) || !os.SameFile(after, info) {
		_ = f.Close()
		return fail(ErrUnsafe)
	}
	if e = lock(f); e != nil {
		_ = f.Close()
		return fail(fmt.Errorf("backup store already in use: %w", e))
	}
	return r, func() { _ = f.Close(); _ = r.Close(); release() }, nil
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
	dir, e := s.db.PrepareDataDir(id, revision)
	return p, dir, e
}
func (s *Store) stopped(id string, revision uint64) (profiledb.Profile, *os.Root, func(), error) {
	p, dir, e := s.profile(id, revision)
	if e != nil {
		return p, nil, nil, e
	}
	lease, e := processes.AcquireStoppedDataLease(s.db.DataRoot(), dir)
	if e != nil {
		return p, nil, nil, e
	}
	r, e := os.OpenRoot(dir)
	if e != nil {
		_ = lease.Close()
		return p, nil, nil, e
	}
	return p, r, func() { _ = r.Close(); _ = lease.Close() }, nil
}
func uniqueStage(r *os.Root, parent string) (id, name string, err error) {
	for range 16 {
		var b [16]byte
		if _, err = rand.Read(b[:]); err != nil {
			return "", "", err
		}
		id = hex.EncodeToString(b[:])
		if _, e := r.Lstat(filepath.Join(parent, id)); e == nil {
			continue
		} else if !errors.Is(e, os.ErrNotExist) {
			return "", "", e
		}
		name = filepath.Join(parent, ".stage-"+id)
		if err = r.Mkdir(name, 0700); err == nil {
			return id, name, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", "", err
		}
	}
	return "", "", errors.New("cannot allocate backup ID")
}
func checkCapacity(ctx context.Context, s *Store, r *os.Root, info treeInfo) error {
	occupied, e := usage(ctx, r, s.storageLimit)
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
	return nil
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
	if !fi.Mode().IsRegular() {
		return ErrUnsafe
	}
	f, e := openRegular(r, metadataFile)
	if e != nil {
		return e
	}
	defer f.Close()
	if !noExtraLinks(f) {
		return ErrUnsafe
	}
	b, e := io.ReadAll(io.LimitReader(f, 65537))
	if e != nil {
		return e
	}
	if len(b) > 65536 {
		return ErrIntegrity
	}
	if e = json.Unmarshal(b, value); e != nil {
		return ErrIntegrity
	}
	return nil
}
func stagePayload(r *os.Root, stage string) (*os.Root, *os.Root, error) {
	stageRoot, e := r.OpenRoot(stage)
	if e != nil {
		return nil, nil, e
	}
	if e = stageRoot.Mkdir("payload", 0700); e != nil {
		_ = stageRoot.Close()
		return nil, nil, e
	}
	dest, e := stageRoot.OpenRoot("payload")
	if e != nil {
		_ = stageRoot.Close()
		return nil, nil, e
	}
	return stageRoot, dest, nil
}
func (s *Store) publish(ctx context.Context, r *os.Root, stage, parent, id string) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	target := filepath.Join(parent, id)
	if _, e := r.Lstat(target); e == nil {
		return ErrInvalid
	} else if !errors.Is(e, os.ErrNotExist) {
		return e
	}
	if e := r.Rename(stage, target); e != nil {
		return e
	}
	if e := s.commitSync(r, parent); e != nil {
		return fmt.Errorf("%w: %v", ErrDurabilityUncertain, e)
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
	if e := tx.ready(); e != nil {
		return Manifest{}, e
	}
	s, root, source, profile, ctx := tx.store, tx.root, tx.source, tx.profile, tx.ctx
	id, revision := profile.ID, profile.Revision
	before, e := walk(ctx, source, nil, true)
	if e != nil {
		return Manifest{}, e
	}
	if e = checkCapacity(ctx, s, root, before); e != nil {
		return Manifest{}, e
	}
	bid, stage, e := uniqueStage(root, snapshotDir)
	if e != nil {
		return Manifest{}, e
	}
	defer root.RemoveAll(stage)
	staged, dest, e := stagePayload(root, stage)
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
	p, _, e := s.profile(id, revision)
	if e != nil {
		return Manifest{}, e
	}
	if p != profile {
		return Manifest{}, ErrChanged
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
	if e = errors.Join(dest.Close(), staged.Close()); e != nil {
		return Manifest{}, e
	}
	if e = s.publish(ctx, root, stage, snapshotDir, bid); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Manifest{}, e
	}
	if e == nil {
		tx.lastSnapshot = m
	}
	return m, e
}
func match(m Manifest, info treeInfo) bool {
	return m.PayloadSHA256 == info.SHA256 && m.Bytes == info.Bytes && m.Entries == info.Entries
}
func openCopy(r *os.Root, parent, id string) (*os.Root, error) {
	if !identifier.MatchString(id) {
		return nil, ErrInvalid
	}
	name := filepath.Join(parent, id)
	if e := checkDir(r, name); e != nil {
		return nil, e
	}
	return r.OpenRoot(name)
}
func snapshot(r *os.Root, id string) (Manifest, *os.Root, error) {
	copied, e := openCopy(r, snapshotDir, id)
	if e != nil {
		return Manifest{}, nil, e
	}
	defer copied.Close()
	var m Manifest
	if e = readMeta(copied, &m); e != nil {
		return Manifest{}, nil, e
	}
	if !m.valid() || m.ID != id {
		return Manifest{}, nil, ErrIntegrity
	}
	if e = checkDir(copied, "payload"); e != nil {
		return Manifest{}, nil, e
	}
	payload, e := copied.OpenRoot("payload")
	return m, payload, e
}
func (s *Store) Verify(ctx context.Context, id string) (Manifest, error) {
	root, release, e := s.acquire(ctx)
	if e != nil {
		return Manifest{}, e
	}
	defer release()
	m, payload, e := snapshot(root, id)
	if e != nil {
		return Manifest{}, e
	}
	defer payload.Close()
	info, e := walk(ctx, payload, nil, false)
	if e != nil {
		return Manifest{}, e
	}
	if !match(m, info) {
		return Manifest{}, ErrIntegrity
	}
	return m, nil
}

// StageRestore verifies the backup and copies it into a new private staging
// generation. It requires the same profile ID, data directory and family,
// but never writes to the current live directory or changes its pin.
func (s *Store) StageRestore(ctx context.Context, backupID, id string, revision uint64) (StagedRestore, error) {
	var result StagedRestore
	err := s.WithStopped(ctx, id, revision, func(tx *Stopped) error { var e error; result, e = tx.stageRestore(backupID, false); return e })
	return result, err
}
func (tx *Stopped) stageRestore(backupID string, historical bool) (StagedRestore, error) {
	if e := tx.ready(); e != nil {
		return StagedRestore{}, e
	}
	s, root, profile, ctx := tx.store, tx.root, tx.profile, tx.ctx
	id, revision := profile.ID, profile.Revision
	m, source, e := snapshot(root, backupID)
	if e != nil {
		return StagedRestore{}, e
	}
	defer source.Close()
	if m.ProfileID != profile.ID || m.Family != profile.Family || (!historical && m.DataDirID != profile.DataDirID) || (historical && m.Revision >= profile.Revision) {
		return StagedRestore{}, ErrInvalid
	}
	info, e := walk(ctx, source, nil, false)
	if e != nil {
		return StagedRestore{}, e
	}
	if !match(m, info) {
		return StagedRestore{}, ErrIntegrity
	}
	if e = checkCapacity(ctx, s, root, info); e != nil {
		return StagedRestore{}, e
	}
	sid, stage, e := uniqueStage(root, restoreDir)
	if e != nil {
		return StagedRestore{}, e
	}
	defer root.RemoveAll(stage)
	staged, dest, e := stagePayload(root, stage)
	if e != nil {
		return StagedRestore{}, e
	}
	defer staged.Close()
	defer dest.Close()
	copied, e := walk(ctx, source, dest, false)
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
	p, _, e := s.profile(id, revision)
	if e != nil {
		return StagedRestore{}, e
	}
	if p != profile {
		return StagedRestore{}, ErrChanged
	}
	restored := StagedRestore{Schema: schema, ID: sid, Backup: m, TargetRevision: revision, CreatedAt: time.Now().UTC()}
	restored.ManifestSHA256 = restoreHash(restored)
	if e = writeMeta(staged, restored); e != nil {
		return StagedRestore{}, e
	}
	if e = syncDir(staged, "."); e != nil {
		return StagedRestore{}, e
	}
	if e = errors.Join(dest.Close(), staged.Close()); e != nil {
		return StagedRestore{}, e
	}
	if e = s.publish(ctx, root, stage, restoreDir, sid); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return StagedRestore{}, e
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
	defer copied.Close()
	var m StagedRestore
	if e = readMeta(copied, &m); e != nil {
		return StagedRestore{}, e
	}
	if !m.valid() || m.ID != id {
		return StagedRestore{}, ErrIntegrity
	}
	if e = checkDir(copied, "payload"); e != nil {
		return StagedRestore{}, e
	}
	payload, e := copied.OpenRoot("payload")
	if e != nil {
		return StagedRestore{}, e
	}
	defer payload.Close()
	info, e := walk(ctx, payload, nil, false)
	if e != nil {
		return StagedRestore{}, e
	}
	if !match(m.Backup, info) {
		return StagedRestore{}, ErrIntegrity
	}
	return m, nil
}
