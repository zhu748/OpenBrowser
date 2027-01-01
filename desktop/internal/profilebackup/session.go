package profilebackup

import (
	"context"
	"errors"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"io/fs"
	"os"
	"path/filepath"
)

// Stopped is a transient capability scoped to one WithStopped callback. Its
// supervisor lease and backup-store lock remain held until the callback ends.
// Not safe to use concurrently or retain; never expose through Wails.
type Stopped struct {
	store        *Store
	root         *lockedStore
	source       *os.Root
	lease        *processes.StoppedDataLease
	profile      profiledb.Profile
	lastSnapshot Manifest
	ctx          context.Context
	closed       bool
}

func (s *Store) WithStopped(ctx context.Context, id string, revision uint64, fn func(*Stopped) error) error {
	if fn == nil || !identifier.MatchString(id) || revision == 0 {
		return ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	p, e := s.db.GetProfile(id)
	if e != nil {
		return e
	}
	if p.Revision != revision {
		return profiledb.ErrStale
	}
	if p.Archived {
		return profiledb.ErrProfileArchived
	}
	// The stopped acquisition below repeats the revision/archive check
	// after obtaining the backup lock, before opening any live data.
	root, release, e := s.acquire(ctx)
	if e != nil {
		return e
	}
	defer release()
	p, lease, e := s.stopped(id, revision)
	if e != nil {
		return e
	}
	defer lease.Close()
	tx := &Stopped{store: s, root: root, source: lease.Root(), lease: lease, profile: p, ctx: ctx}
	defer func() { tx.closed = true }()
	if e = tx.checkCurrent(); e != nil {
		return e
	}
	return fn(tx)
}
func (tx *Stopped) ready() error {
	if tx == nil || tx.closed {
		return ErrInvalid
	}
	if e := tx.ctx.Err(); e != nil {
		return e
	}
	if e := tx.root.validate(); e != nil {
		return e
	}
	return tx.lease.Validate()
}

// The DB-locked CommitGeneration callback uses ready(), never these methods;
// that callback may not recursively acquire the profile store lock.
func (tx *Stopped) checkIdentity() error {
	if tx == nil || tx.closed {
		return ErrInvalid
	}
	if e := tx.root.validate(); e != nil {
		return e
	}
	if e := tx.lease.Validate(); e != nil {
		return e
	}
	return tx.store.db.CheckDataDirIdentity(tx.profile.ID, tx.profile.Revision, tx.source)
}
func (tx *Stopped) checkCurrent() error {
	if tx == nil || tx.closed {
		return ErrInvalid
	}
	if e := tx.ctx.Err(); e != nil {
		return e
	}
	return tx.checkIdentity()
}
func (tx *Stopped) Profile() profiledb.Profile {
	if tx == nil {
		return profiledb.Profile{}
	}
	return tx.profile
}

// HistoricalManifest reads and verifies an older backup belonging to this
// profile and family. DataDirID may refer to a retired COW generation.
func (tx *Stopped) HistoricalManifest(id string) (Manifest, error) {
	if e := tx.checkCurrent(); e != nil {
		return Manifest{}, e
	}
	m, copied, e := snapshot(tx.root, id)
	if e != nil {
		return Manifest{}, e
	}
	defer copied.close()
	if m.ProfileID != tx.profile.ID || m.Family != tx.profile.Family || m.Revision >= tx.profile.Revision {
		return Manifest{}, ErrInvalid
	}
	if e = copied.verify(tx.ctx, m, m); e != nil {
		return Manifest{}, e
	}
	if e = tx.checkCurrent(); e != nil {
		return Manifest{}, e
	}
	return m, nil
}
func (tx *Stopped) StageHistoricalRestore(m Manifest) (StagedRestore, error) {
	if !m.valid() {
		return StagedRestore{}, ErrInvalid
	}
	return tx.stageRestore(m.ID, true, &m)
}

// CandidateProof binds a freshly populated directory to this exact stopped
// transaction and immutable source payload. Validate rehashes without touching
// profiledb (it is called under the DB's commit lock).
type CandidateProof struct {
	tx        *Stopped
	directory string
	identity  fs.FileInfo
	expected  Manifest
	latest    Manifest
	restore   *StagedRestore
}

func (tx *Stopped) PopulateSnapshot(candidate *profiledb.GenerationCandidate, expected Manifest) (*CandidateProof, error) {
	if e := tx.checkCurrent(); e != nil {
		return nil, e
	}
	m, copied, e := snapshot(tx.root, expected.ID)
	if e != nil {
		return nil, e
	}
	defer copied.close()
	if m != expected || m != tx.lastSnapshot || m.ProfileID != tx.profile.ID || m.Family != tx.profile.Family || m.DataDirID != tx.profile.DataDirID || m.Revision != tx.profile.Revision || m.Version != tx.profile.Version || m.KernelDigest != tx.profile.KernelDigest {
		return nil, ErrInvalid
	}
	// This backup must reflect data still held by the stopped session, not
	// merely have the same metadata revision as a previous browser session.
	actual, e := walk(tx.ctx, tx.source, nil, true)
	if e != nil {
		return nil, e
	}
	if !match(m, actual) {
		return nil, ErrChanged
	}
	return tx.populate(candidate, m, copied, nil)
}
func (tx *Stopped) PopulateStagedRestore(candidate *profiledb.GenerationCandidate, expected StagedRestore) (*CandidateProof, error) {
	if e := tx.checkCurrent(); e != nil {
		return nil, e
	}
	copied, e := openCopy(tx.root, restoreDir, expected.ID)
	if e != nil {
		return nil, e
	}
	defer copied.close()
	var r StagedRestore
	if e = readMeta(copied.directory, &r); e != nil {
		return nil, e
	}
	if !r.valid() || r != expected || r.TargetRevision != tx.profile.Revision || r.Backup.ProfileID != tx.profile.ID || r.Backup.Family != tx.profile.Family || r.Backup.Revision >= tx.profile.Revision {
		return nil, ErrInvalid
	}
	return tx.populate(candidate, r.Backup, copied, &r)
}
func (tx *Stopped) populate(candidate *profiledb.GenerationCandidate, m Manifest, source *openedCopy, restore *StagedRestore) (*CandidateProof, error) {
	if e := tx.checkCurrent(); e != nil {
		return nil, e
	}
	if candidate == nil || candidate.ProfileID() != tx.profile.ID || candidate.SourceRevision() != tx.profile.Revision {
		return nil, ErrInvalid
	}
	pin := candidate.TargetPin()
	if pin.Family != tx.profile.Family || restore != nil && (pin.Version != m.Version || pin.KernelDigest != m.KernelDigest) {
		return nil, ErrInvalid
	}
	dir := candidate.Directory()
	dataRoot := tx.store.db.DataRoot()
	current := filepath.Join(dataRoot, tx.profile.DataDirID)
	if candidate.SourceDirectory() != current || filepath.Dir(dir) != dataRoot || !identifier.MatchString(filepath.Base(dir)) || dir == current {
		return nil, ErrInvalid
	}
	root, e := os.OpenRoot(dataRoot)
	if e != nil {
		return nil, e
	}
	defer root.Close()
	name := filepath.Base(dir)
	if e = checkDir(root, name); e != nil {
		return nil, e
	}
	identity, e := root.Lstat(name)
	if e != nil {
		return nil, e
	}
	dest, e := openChild(root, name)
	if e != nil {
		return nil, e
	}
	defer dest.Close()
	if e = tx.store.db.CheckGenerationDirectory(candidate, dest); e != nil {
		return nil, e
	}
	existing, e := boundedReadDir(tx.ctx, dest, ".", 1)
	if e != nil {
		return nil, e
	}
	if len(existing) != 0 {
		return nil, ErrInvalid
	}
	actual, e := walk(tx.ctx, source.payload, nil, false)
	if e != nil {
		return nil, e
	}
	if !match(m, actual) {
		return nil, ErrIntegrity
	}
	if e = checkCapacity(tx.ctx, tx.store, tx.root, actual); e != nil {
		return nil, e
	}
	copied, e := walk(tx.ctx, source.payload, dest, false)
	if e != nil {
		return nil, e
	}
	if !match(m, copied) {
		return nil, ErrIntegrity
	}
	if e = source.validate(); e != nil {
		return nil, e
	}
	var meta any = m
	if restore != nil {
		meta = *restore
	}
	if e = verifyMeta(source.directory, meta); e != nil {
		return nil, e
	}
	if e = tx.store.db.CheckGenerationDirectory(candidate, dest); e != nil {
		return nil, e
	}
	if e = tx.checkCurrent(); e != nil {
		return nil, e
	}
	proof := &CandidateProof{tx: tx, directory: dir, identity: identity, expected: m, latest: tx.lastSnapshot, restore: restore}
	if e = proof.Validate(dir); e != nil {
		return nil, e
	}
	return proof, nil
}

// Validate is called synchronously by profiledb.CommitGeneration. It uses only
// the already-reserved private directory and the closed-over source digest.
func (p *CandidateProof) Validate(directory string) error {
	if p == nil || p.tx == nil || directory != p.directory {
		return ErrInvalid
	}
	if e := p.tx.ready(); e != nil {
		return e
	}
	// Preserve a fresh, durable snapshot of the current data even for rollback.
	latest := p.latest
	if !latest.valid() || latest != p.tx.lastSnapshot {
		return ErrInvalid
	}
	actual, e := walk(p.tx.ctx, p.tx.source, nil, true)
	if e != nil {
		return e
	}
	if !match(latest, actual) {
		return ErrChanged
	}
	verifySnapshot := func(expected Manifest) error {
		m, copy, e := snapshot(p.tx.root, expected.ID)
		if e != nil {
			return e
		}
		defer copy.close()
		if m != expected {
			return ErrIntegrity
		}
		return copy.verify(p.tx.ctx, m, m)
	}
	// A cached manifest alone is not a durable backup. Reconcile the mandatory
	// fresh published snapshot and exact user-selected historical receipt.
	if e = verifySnapshot(latest); e != nil {
		return e
	}
	if p.restore != nil {
		if e = verifySnapshot(p.expected); e != nil {
			return e
		}
		copy, e := openCopy(p.tx.root, restoreDir, p.restore.ID)
		if e != nil {
			return e
		}
		defer copy.close()
		if e = copy.verify(p.tx.ctx, p.expected, *p.restore); e != nil {
			return e
		}
	}

	fi, e := os.Lstat(directory)
	if e != nil {
		return e
	}
	if !privateDirectory(fi) || !os.SameFile(fi, p.identity) {
		return ErrUnsafe
	}
	root, e := os.OpenRoot(directory)
	if e != nil {
		return e
	}
	defer root.Close()
	pinned, e := root.Stat(".")
	if e != nil || !os.SameFile(pinned, p.identity) {
		return ErrUnsafe
	}
	info, e := walk(p.tx.ctx, root, nil, false)
	if e != nil {
		return e
	}
	if !match(p.expected, info) {
		return ErrIntegrity
	}
	if after, e := os.Lstat(directory); e != nil || !os.SameFile(after, p.identity) {
		return errors.Join(ErrUnsafe, e)
	}
	if e = syncDir(root, "."); e != nil {
		return e
	}
	return p.tx.ready()
}

// HistoricalStage validates that the staged historical copy belongs to this exact current
// profile revision. It does not select a kernel or activate the stage.
func (tx *Stopped) HistoricalStage(id string) (StagedRestore, error) {
	if e := tx.checkCurrent(); e != nil {
		return StagedRestore{}, e
	}
	copied, e := openCopy(tx.root, restoreDir, id)
	if e != nil {
		return StagedRestore{}, e
	}
	defer copied.close()
	var r StagedRestore
	if e = readMeta(copied.directory, &r); e != nil {
		return StagedRestore{}, e
	}
	if !r.valid() || r.ID != id || r.TargetRevision != tx.profile.Revision || r.Backup.ProfileID != tx.profile.ID || r.Backup.Family != tx.profile.Family || r.Backup.Revision >= tx.profile.Revision {
		return StagedRestore{}, ErrInvalid
	}
	if e = copied.verify(tx.ctx, r.Backup, r); e != nil {
		return StagedRestore{}, e
	}
	if e = tx.checkCurrent(); e != nil {
		return StagedRestore{}, e
	}
	return r, nil
}
