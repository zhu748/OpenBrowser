package profilebackup

import (
	"context"
	"errors"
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
	root, source *os.Root
	profile      profiledb.Profile
	lastSnapshot Manifest
	ctx          context.Context
	closed       bool
}

func (s *Store) WithStopped(ctx context.Context, id string, revision uint64, fn func(*Stopped) error) error {
	if fn == nil {
		return ErrInvalid
	}
	root, release, e := s.acquire(ctx)
	if e != nil {
		return e
	}
	defer release()
	p, source, unlock, e := s.stopped(id, revision)
	if e != nil {
		return e
	}
	defer unlock()
	tx := &Stopped{store: s, root: root, source: source, profile: p, ctx: ctx}
	defer func() { tx.closed = true }()
	return fn(tx)
}
func (tx *Stopped) ready() error {
	if tx == nil || tx.closed {
		return ErrInvalid
	}
	return tx.ctx.Err()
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
	if e := tx.ready(); e != nil {
		return Manifest{}, e
	}
	m, payload, e := snapshot(tx.root, id)
	if e != nil {
		return Manifest{}, e
	}
	defer payload.Close()
	if m.ProfileID != tx.profile.ID || m.Family != tx.profile.Family || m.Revision >= tx.profile.Revision {
		return Manifest{}, ErrInvalid
	}
	info, e := walk(tx.ctx, payload, nil, false)
	if e != nil {
		return Manifest{}, e
	}
	if !match(m, info) {
		return Manifest{}, ErrIntegrity
	}
	return m, nil
}
func (tx *Stopped) StageHistoricalRestore(id string) (StagedRestore, error) {
	return tx.stageRestore(id, true)
}

// CandidateProof binds a freshly populated directory to this exact stopped
// transaction and immutable source payload. Validate rehashes without touching
// profiledb (it is called under the DB's commit lock).
type CandidateProof struct {
	tx        *Stopped
	directory string
	identity  fs.FileInfo
	expected  Manifest
}

func (tx *Stopped) PopulateSnapshot(candidate *profiledb.GenerationCandidate, backupID string) (*CandidateProof, error) {
	if e := tx.ready(); e != nil {
		return nil, e
	}
	m, payload, e := snapshot(tx.root, backupID)
	if e != nil {
		return nil, e
	}
	defer payload.Close()
	if m.ProfileID != tx.profile.ID || m.Family != tx.profile.Family || m.DataDirID != tx.profile.DataDirID || m.Revision != tx.profile.Revision || m.Version != tx.profile.Version || m.KernelDigest != tx.profile.KernelDigest {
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
	return tx.populate(candidate, m, payload, false)
}
func (tx *Stopped) PopulateStagedRestore(candidate *profiledb.GenerationCandidate, id string) (*CandidateProof, error) {
	if e := tx.ready(); e != nil {
		return nil, e
	}
	copied, e := openCopy(tx.root, restoreDir, id)
	if e != nil {
		return nil, e
	}
	defer copied.Close()
	var r StagedRestore
	if e = readMeta(copied, &r); e != nil {
		return nil, e
	}
	if !r.valid() || r.ID != id || r.TargetRevision != tx.profile.Revision || r.Backup.ProfileID != tx.profile.ID || r.Backup.Family != tx.profile.Family || r.Backup.Revision >= tx.profile.Revision {
		return nil, ErrInvalid
	}
	if e = checkDir(copied, "payload"); e != nil {
		return nil, e
	}
	payload, e := copied.OpenRoot("payload")
	if e != nil {
		return nil, e
	}
	defer payload.Close()
	return tx.populate(candidate, r.Backup, payload, true)
}
func (tx *Stopped) populate(candidate *profiledb.GenerationCandidate, m Manifest, source *os.Root, restore bool) (*CandidateProof, error) {
	if e := tx.ready(); e != nil {
		return nil, e
	}
	if candidate == nil || candidate.ProfileID() != tx.profile.ID || candidate.SourceRevision() != tx.profile.Revision {
		return nil, ErrInvalid
	}
	pin := candidate.TargetPin()
	if pin.Family != tx.profile.Family || restore && (pin.Version != m.Version || pin.KernelDigest != m.KernelDigest) {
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
	dest, e := root.OpenRoot(name)
	if e != nil {
		return nil, e
	}
	defer dest.Close()
	existing, e := fs.ReadDir(dest.FS(), ".")
	if e != nil {
		return nil, e
	}
	if len(existing) != 0 {
		return nil, ErrInvalid
	}
	actual, e := walk(tx.ctx, source, nil, false)
	if e != nil {
		return nil, e
	}
	if !match(m, actual) {
		return nil, ErrIntegrity
	}
	if e = checkCapacity(tx.ctx, tx.store, tx.root, actual); e != nil {
		return nil, e
	}
	copied, e := walk(tx.ctx, source, dest, false)
	if e != nil {
		return nil, e
	}
	if !match(m, copied) {
		return nil, ErrIntegrity
	}
	proof := &CandidateProof{tx: tx, directory: dir, identity: identity, expected: m}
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
	latest := p.tx.lastSnapshot
	if !latest.valid() {
		return ErrInvalid
	}
	actual, e := walk(p.tx.ctx, p.tx.source, nil, true)
	if e != nil {
		return e
	}
	if !match(latest, actual) {
		return ErrChanged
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
	return syncDir(root, ".")
}

// HistoricalStage validates that the staged historical copy belongs to this exact current
// profile revision. It does not select a kernel or activate the stage.
func (tx *Stopped) HistoricalStage(id string) (StagedRestore, error) {
	if e := tx.ready(); e != nil {
		return StagedRestore{}, e
	}
	copied, e := openCopy(tx.root, restoreDir, id)
	if e != nil {
		return StagedRestore{}, e
	}
	defer copied.Close()
	var r StagedRestore
	if e = readMeta(copied, &r); e != nil {
		return StagedRestore{}, e
	}
	if !r.valid() || r.ID != id || r.TargetRevision != tx.profile.Revision || r.Backup.ProfileID != tx.profile.ID || r.Backup.Family != tx.profile.Family || r.Backup.Revision >= tx.profile.Revision {
		return StagedRestore{}, ErrInvalid
	}
	if e = checkDir(copied, "payload"); e != nil {
		return StagedRestore{}, e
	}
	payload, e := copied.OpenRoot("payload")
	if e != nil {
		return StagedRestore{}, e
	}
	defer payload.Close()
	info, e := walk(tx.ctx, payload, nil, false)
	if e != nil {
		return StagedRestore{}, e
	}
	if !match(r.Backup, info) {
		return StagedRestore{}, ErrIntegrity
	}
	return r, nil
}
