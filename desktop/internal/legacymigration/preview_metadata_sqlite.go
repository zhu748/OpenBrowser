package legacymigration

// This private Go-only artifact publisher reuses the same checked target and
// no-replace stage primitives as the offline legacy group manifest. It cannot
// create a live preview store, import a database or accept arbitrary bytes.
import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

const PreviewMetadataSQLiteFilename = "openbrowser-preview-metadata-v1.sqlite"

var ErrPreviewMetadataTargetConflict = errors.New("preview metadata export requires a new, empty private directory")

type PreviewMetadataSQLiteReceipt struct {
	Filename            string                               `json:"filename"`
	Artifact            profiledb.MetadataSQLiteArtifactInfo `json:"artifact"`
	DurabilityUncertain bool                                 `json:"durabilityUncertain"`
}

// PublishPreviewMetadataSQLite uses only a frozen profiledb capability. The
// caller (future trusted native orchestration) must explicitly authorize this
// metadata-only export and choose an already-existing empty private target;
// no directory is created or permission changed here. No overwrite/replay.
func PublishPreviewMetadataSQLite(ctx context.Context, candidate *profiledb.MetadataSQLiteCandidate, destination string, confirmedMetadataOnly bool) (PreviewMetadataSQLiteReceipt, error) {
	return publishPreviewMetadataSQLite(ctx, candidate, destination, confirmedMetadataOnly, previewMetadataPublishHooks{})
}

type previewMetadataPublishHooks struct {
	beforePublish, afterPublish func()
	syncRoot                    func(*os.Root) error
}

// ancestorContains matches visible directory identities instead of trusting
// a path prefix. Subordinate mount aliases require a separate platform proof;
// this ancestor walk alone cannot detect them.
func ancestorContains(path string, want os.FileInfo) (bool, error) {
	if !filepath.IsAbs(path) || want == nil {
		return false, ErrDestination
	}
	for {
		info, e := os.Lstat(path)
		if e != nil || !previewMetadataAncestorSafe(info) {
			return false, ErrDestination
		}
		if os.SameFile(info, want) {
			return true, nil
		}
		parent := filepath.Dir(path)
		if parent == path {
			return false, nil
		}
		path = parent
	}
}
func independentPreviewMetadataTarget(dst *backupRoot, source string, sourceID os.FileInfo) bool {
	if dst.verify() != nil || sourceID == nil || within(source, dst.canonical) || within(dst.canonical, source) || within(source, dst.original) || within(dst.original, source) {
		return false
	}
	visible, e := os.Lstat(source)
	if e != nil || !previewMetadataAncestorSafe(visible) || !os.SameFile(visible, sourceID) {
		return false
	}
	if yes, e := ancestorContains(dst.canonical, sourceID); e != nil || yes {
		return false
	}
	if yes, e := ancestorContains(dst.original, sourceID); e != nil || yes {
		return false
	}
	if yes, e := ancestorContains(source, dst.identity); e != nil || yes {
		return false
	}
	// The two held local roots must have a separately proven compatible
	// native mount/volume identity. No source tree traversal.
	srcRoot, e := os.OpenRoot(source)
	if e != nil {
		return false
	}
	defer srcRoot.Close()
	actual, e := srcRoot.Stat(".")
	if e != nil || !os.SameFile(actual, sourceID) || !backupDirectorySafe(srcRoot, actual, false) {
		return false
	}
	srcFile, e := srcRoot.Open(".")
	if e != nil {
		return false
	}
	defer srcFile.Close()
	dstFile, e := dst.root.Open(".")
	if e != nil {
		return false
	}
	defer dstFile.Close()
	return samePreviewExportMount(source, dst.canonical, srcFile, dstFile) && dst.verify() == nil
}

func publishPreviewMetadataSQLite(ctx context.Context, candidate *profiledb.MetadataSQLiteCandidate, destination string, confirmed bool, hooks previewMetadataPublishHooks) (PreviewMetadataSQLiteReceipt, error) {
	empty := PreviewMetadataSQLiteReceipt{}
	if ctx == nil || candidate == nil || !confirmed {
		if candidate != nil {
			candidate.Close()
		}
		return empty, profiledb.ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	publication, e := candidate.Claim(ctx)
	if e != nil {
		return empty, e
	}
	defer publication.Close()
	if e = publication.ConfirmCurrent(ctx); e != nil {
		return empty, e
	}
	source, sourceID, e := publication.SourceScope()
	if e != nil {
		return empty, e
	}
	dst, e := openBackupRoot(destination, true)
	if e != nil {
		return empty, ErrDestination
	}
	defer dst.root.Close()
	if !independentPreviewMetadataTarget(dst, source, sourceID) {
		return empty, ErrDestination
	}
	if !stageNames(dst) {
		return empty, ErrPreviewMetadataTargetConflict
	}
	body, manifest, e := publication.Material(ctx)
	if e != nil {
		return empty, e
	}
	if manifest.Bytes != int64(len(body)) || manifest.Bytes < 4096 || manifest.Bytes > 32<<20 {
		return empty, ErrIntegrity
	}
	sum := sha256.Sum256(body)
	if hex.EncodeToString(sum[:]) != manifest.SHA256 {
		return empty, ErrIntegrity
	}
	stage, e := newPrivateOutputStage(dst, ".preview-metadata-sqlite-")
	if e != nil {
		return empty, e
	}
	defer stage.finish()
	n, e := stage.file.Write(body)
	body = nil
	if e != nil || int64(n) != manifest.Bytes || stage.file.Sync() != nil {
		return empty, ErrBackup
	}
	if hooks.beforePublish != nil {
		hooks.beforePublish()
	}
	verifyStage := func(ctx context.Context) error {
		if e := ctx.Err(); e != nil {
			return e
		}
		if !independentPreviewMetadataTarget(dst, source, sourceID) || !stageNames(dst, stage.name) {
			return ErrPreviewMetadataTargetConflict
		}
		info, e := stage.file.Stat()
		if e != nil || !backupSourceFileSafe(stage.file, info, dst.root, dst.identity) {
			stage.preserve = true
			return ErrIntegrity
		}
		if e = stage.verify(ctx, stage.name, sum, manifest.Bytes); e != nil {
			// Cancellation itself is not evidence of a changed stage. Preserve
			// it when identity can no longer be proven; finish checks again.
			if ctx.Err() != nil && stage.checkName(stage.name) == nil {
				return ctx.Err()
			}
			stage.preserve = true
			return ErrIntegrity
		}
		return ctx.Err()
	}
	if e = verifyStage(ctx); e != nil {
		return empty, e
	}
	// The only action within the source lock is the bounded stage proof and
	// no-replace link. Independent SQLite validation remains outside it.
	linked, ambiguous := false, false
	e = publication.PublishWhileCurrent(ctx, func() error {
		// Do not call publication methods in this callback (non-reentrant).
		if e := verifyStage(ctx); e != nil {
			return e
		}
		if e := dst.root.Link(stage.name, PreviewMetadataSQLiteFilename); e != nil {
			visible, ve := dst.root.Lstat(PreviewMetadataSQLiteFilename)
			if stage.checkName(stage.name) != nil || ve == nil && os.SameFile(visible, stage.identity) || ve != nil && !errors.Is(ve, os.ErrNotExist) || ve != nil && errors.Is(e, os.ErrExist) {
				ambiguous = true
				stage.preserve = true
				return ErrPublicationUnconfirmed
			}
			if ve == nil {
				return ErrPreviewMetadataTargetConflict
			}
			return ErrBackup
		}
		linked = true
		stage.preserve = true
		return nil
	})
	if e != nil {
		if linked || ambiguous {
			return empty, ErrPublicationUnconfirmed
		}
		return empty, e
	}
	if !linked {
		return empty, ErrPublicationUnconfirmed
	}
	// A successful link must never be reported as simply canceled. Use the
	// limited post-publication reconciliation budget and preserve evidence.
	confirm, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer stop()
	if stage.verify(confirm, PreviewMetadataSQLiteFilename, sum, manifest.Bytes) != nil || stage.checkName(stage.name) != nil {
		return empty, ErrPublicationUnconfirmed
	}
	if e = dst.root.Remove(stage.name); e != nil {
		return empty, ErrPublicationUnconfirmed
	}
	syncRoot := hooks.syncRoot
	if syncRoot == nil {
		syncRoot = syncBackupRoot
	}
	syncErr := syncRoot(dst.root)
	if hooks.afterPublish != nil {
		hooks.afterPublish()
	}
	// Reopen via a new read-only descriptor; no path-based SQLite connection,
	// no arbitrary external input. Recheck actual private file/one link and
	// candidate identity both before and after full independent decode.
	if e = reopenPreviewMetadataSQLite(confirm, dst, stage, publication, sum, manifest.Bytes); e != nil {
		return empty, ErrPublicationUnconfirmed
	}
	if !independentPreviewMetadataTarget(dst, source, sourceID) || publication.ConfirmCurrent(confirm) != nil {
		return empty, ErrPublicationUnconfirmed
	}
	receipt := PreviewMetadataSQLiteReceipt{Filename: PreviewMetadataSQLiteFilename, Artifact: manifest, DurabilityUncertain: syncErr != nil}
	if syncErr != nil {
		return receipt, ErrDurability
	}
	return receipt, nil
}

func reopenPreviewMetadataSQLite(ctx context.Context, dst *backupRoot, stage *snapshotStage, publication *profiledb.MetadataSQLitePublication, sum [32]byte, size int64) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	if !stageNames(dst, PreviewMetadataSQLiteFilename) || stage.verify(ctx, PreviewMetadataSQLiteFilename, sum, size) != nil {
		return ErrIntegrity
	}
	f, e := openRegular(dst.root, PreviewMetadataSQLiteFilename)
	if e != nil {
		return ErrIntegrity
	}
	defer f.Close()
	original, e := f.Stat()
	check := func() bool {
		held, e := f.Stat()
		visible, ve := dst.root.Lstat(PreviewMetadataSQLiteFilename)
		return e == nil && ve == nil && original != nil && os.SameFile(stage.identity, held) && unchanged(original, held) && unchanged(held, visible) && backupPrivateFile(f) && backupSourceFileSafe(f, held, dst.root, dst.identity) && stageNames(dst, PreviewMetadataSQLiteFilename)
	}
	if e != nil || original.Size() != size || !check() {
		return ErrIntegrity
	}
	raw, e := io.ReadAll(io.LimitReader(f, size+1))
	if e != nil || int64(len(raw)) != size || sha256.Sum256(raw) != sum || !check() {
		return ErrIntegrity
	}
	if e = publication.VerifyImage(ctx, raw); e != nil {
		return e
	}
	if !check() || stage.verify(ctx, PreviewMetadataSQLiteFilename, sum, size) != nil {
		return ErrIntegrity
	}
	return ctx.Err()
}
