package legacymigration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"time"
)

var (
	// A visible receipt can be returned on a durability failure only after
	// proving the exact published snapshot again. Unknown publication has
	// no receipt and must not be retried or cleaned up automatically.
	ErrPublicationUnconfirmed = errors.New("SQLite snapshot publication could not be confirmed; reconcile privately before retrying")
	backupGate                = make(chan struct{}, 1)
)

// SnapshotReceipt contains no paths, raw database values or decrypted data.
// SourceCohortSHA256 authenticates the supplied frozen cohort names/sizes/
// hashes, not its origin or whether the caller truly stopped the old app.
// SnapshotSHA256 is the exact standalone published database bytes.
type SnapshotReceipt struct {
	Report             Report `json:"report"`
	SourceCohortSHA256 string `json:"sourceCohortSha256"`
	SnapshotSHA256     string `json:"snapshotSha256"`
	SnapshotBytes      int64  `json:"snapshotBytes"`
}

// BackupOfflineCopy remains the backend report-only convenience API. For
// an exact local snapshot receipt use BackupOfflineCopyVerified instead.
func BackupOfflineCopy(ctx context.Context, frozenDir, destinationDir string, confirmedOffline bool) (Report, error) {
	r, e := BackupOfflineCopyVerified(ctx, frozenDir, destinationDir, confirmedOffline)
	return r.Report, e
}

// BackupOfflineCopyVerified accepts an explicitly prepared, separately
// frozen directory containing only DB/WAL/SHM. Callers must not discover old
// live application roots or infer renderer paths. An existing private
// destination is required and never overwritten. The pure-Go SQLite driver
// opens only exact-name unlinked staging descriptors, not host paths. This
// backend is not a credential importer, migration applier or Wails binding.
func BackupOfflineCopyVerified(ctx context.Context, frozenDir, destinationDir string, confirmedOffline bool) (SnapshotReceipt, error) {
	return backupOfflineCopy(ctx, frozenDir, destinationDir, confirmedOffline, backupHooks{})
}

// Hooks are private synthetic fault seams, never supplied by callers.
type backupHooks struct {
	beforeSQLite, beforePublish, afterPublish func()
	syncDir                                   func(*os.Root) error
}

func backupOfflineCopy(ctx context.Context, frozenDir, destinationDir string, confirmedOffline bool, hooks backupHooks) (SnapshotReceipt, error) {
	if !confirmedOffline {
		return SnapshotReceipt{}, ErrOfflineRequired
	}
	if e := ctx.Err(); e != nil {
		return SnapshotReceipt{}, e
	}
	select {
	case backupGate <- struct{}{}:
		defer func() { <-backupGate }()
	case <-ctx.Done():
		return SnapshotReceipt{}, ctx.Err()
	}
	if e := ctx.Err(); e != nil {
		return SnapshotReceipt{}, e
	}
	src, e := openBackupRoot(frozenDir, false)
	if e != nil {
		return SnapshotReceipt{}, ErrSourceLayout
	}
	defer src.root.Close()
	dst, e := openBackupRoot(destinationDir, true)
	if e != nil {
		return SnapshotReceipt{}, ErrDestination
	}
	defer dst.root.Close()
	if os.SameFile(src.identity, dst.identity) || within(src.canonical, dst.canonical) || within(dst.canonical, src.canonical) {
		return SnapshotReceipt{}, ErrDestination
	}
	if _, e = dst.root.Lstat(BackupFilename); e == nil {
		return SnapshotReceipt{}, ErrDestinationExists
	} else if !errors.Is(e, os.ErrNotExist) || !noBackupSidecars(dst.root) {
		return SnapshotReceipt{}, ErrDestination
	}
	initial, e := scan(src.root)
	if e != nil {
		return SnapshotReceipt{}, e
	}
	v := newBackupVFS(ctx, dst.root)
	defer v.finish()
	hashes, e := captureBackupCohort(ctx, src, initial, v)
	if e != nil {
		return SnapshotReceipt{}, e
	}
	if _, e = v.addSeed(backupVFSOutput, 0, nil); e != nil {
		return SnapshotReceipt{}, e
	}
	if hooks.beforeSQLite != nil {
		hooks.beforeSQLite()
	}
	if e = src.sourceVerify(); e != nil {
		return SnapshotReceipt{}, e
	}
	if e = dst.verify(); e != nil {
		return SnapshotReceipt{}, e
	}
	w, hasWAL := initial[walName]
	report, e := sqliteBackupExact(ctx, v, hasWAL && w.Size() > 32)
	if e != nil {
		if ctx.Err() != nil {
			return SnapshotReceipt{}, ctx.Err()
		}
		if errors.Is(v.fault, ErrBackupCapacity) {
			return SnapshotReceipt{}, ErrBackupCapacity
		}
		return SnapshotReceipt{}, e
	}
	out, e := v.output()
	if e != nil {
		return SnapshotReceipt{}, e
	}
	if e = out.file.Sync(); e != nil {
		return SnapshotReceipt{}, ErrBackup
	}
	var header [100]byte
	if _, e = io.ReadFull(io.NewSectionReader(out.file, 0, int64(len(header))), header[:]); e != nil ||
		string(header[:16]) != "SQLite format 3\x00" || header[18] != 1 || header[19] != 1 {
		return SnapshotReceipt{}, ErrIntegrity
	}
	sha, e := digestBackupFile(ctx, out.file, out.size)
	if e != nil {
		return SnapshotReceipt{}, e
	}
	result := SnapshotReceipt{report, cohortDigest(initial, hashes), hex.EncodeToString(sha[:]), out.size}
	if e = verifyBackupSource(ctx, src, initial, hashes); e != nil {
		return SnapshotReceipt{}, e
	}
	if e = dst.verify(); e != nil {
		return SnapshotReceipt{}, e
	}
	stage, e := newSnapshotStage(dst)
	if e != nil {
		return SnapshotReceipt{}, e
	}
	defer stage.finish()
	h := sha256.New()
	n, e := io.Copy(io.MultiWriter(stage.file, h), contextReader{ctx, io.NewSectionReader(out.file, 0, out.size)})
	if e != nil || n != out.size || hex.EncodeToString(h.Sum(nil)) != result.SnapshotSHA256 {
		return SnapshotReceipt{}, sqlFailure(ctx, ErrIntegrity)
	}
	if e = stage.file.Sync(); e != nil {
		return SnapshotReceipt{}, ErrBackup
	}
	if e = v.finish(); e != nil {
		return SnapshotReceipt{}, ErrBackup
	}
	if hooks.beforePublish != nil {
		hooks.beforePublish()
	}
	// Final source cohort proof before the publication boundary. A source
	// path mismatch, changed bytes, or newly appeared artifact is refusal.
	if e = verifyBackupSource(ctx, src, initial, hashes); e != nil {
		return SnapshotReceipt{}, e
	}
	if e = stage.verify(ctx, stage.name, sha, result.SnapshotBytes); e != nil {
		stage.preserve = true
		return SnapshotReceipt{}, e
	}
	if !noBackupSidecars(dst.root) {
		return SnapshotReceipt{}, ErrDestination
	}
	if e = ctx.Err(); e != nil {
		return SnapshotReceipt{}, e
	}
	// File link is an atomic no-overwrite publication of the already synced
	// stage file, relative to the pinned destination. Never follow an
	// absolute destination, replace a prior snapshot or remove an unknown
	// file to make publication succeed.
	if e = dst.root.Link(stage.name, BackupFilename); e != nil {
		if stage.checkName(stage.name) != nil || dst.verify() != nil {
			stage.preserve = true
			return SnapshotReceipt{}, ErrPublicationUnconfirmed
		}
		visible, current := dst.root.Lstat(BackupFilename)
		// EEXIST is a definite refusal only when the distinct existing
		// destination can actually be observed. Our own inode, a substituted
		// stage or a disappeared target after EEXIST is not such evidence.
		if errors.Is(e, os.ErrExist) && current == nil && !os.SameFile(visible, stage.identity) {
			return SnapshotReceipt{}, ErrDestinationExists
		}
		if !errors.Is(current, os.ErrNotExist) || errors.Is(e, os.ErrExist) {
			stage.preserve = true
			return SnapshotReceipt{}, ErrPublicationUnconfirmed
		}
		return SnapshotReceipt{}, ErrBackup
	}
	stage.preserve = true // no blind cleanup after crossing publication
	if hooks.afterPublish != nil {
		hooks.afterPublish()
	}
	// Never turn a known visible commit into a false canceled receipt.
	confirm, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Minute)
	defer cancel()
	if e = stage.verify(confirm, BackupFilename, sha, result.SnapshotBytes); e != nil || !noBackupSidecars(dst.root) {
		return SnapshotReceipt{}, ErrPublicationUnconfirmed
	}
	if e := stage.checkName(stage.name); e != nil {
		return SnapshotReceipt{}, ErrPublicationUnconfirmed
	}
	// Remove only the exact owned transient link after proving both
	// names. If removal/flush fails, keep the visible snapshot and return
	// an explicitly uncertain durability receipt, not a failed overwrite.
	removeErr := dst.root.Remove(stage.name)
	syncFn := hooks.syncDir
	if syncFn == nil {
		syncFn = syncBackupRoot
	}
	syncErr := syncFn(dst.root)
	if e = stage.verify(confirm, BackupFilename, sha, result.SnapshotBytes); e != nil || !noBackupSidecars(dst.root) {
		return SnapshotReceipt{}, ErrPublicationUnconfirmed
	}
	if removeErr != nil || syncErr != nil {
		return result, ErrDurability
	}
	return result, nil
}

func sqlFailure(ctx context.Context, fallback error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fallback
}
