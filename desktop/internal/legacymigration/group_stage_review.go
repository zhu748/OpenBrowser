package legacymigration

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
)

const maxGroupStageBytes = 16 << 20

// ReviewedGroupStage is a content-bound group-only projection. It is
// produced only from a fresh re-read of the exact approved private snapshot
// and canonical stage artifact; the manifest itself is not an authority.
type ReviewedGroupStage struct {
	SourceSHA256   string
	PlanSHA256     string
	ManifestSHA256 string
	Groups         []GroupStageRecord
}

// ReviewGroupStage verifies the already selected trusted native paths. The
// optional expectedManifest digest is mandatory for applying callers; it
// is omitted only to prepare a new human review. The renderer must never
// supply either directory path.
func ReviewGroupStage(ctx context.Context, snapshotDir, stageDir, expectedSource, approvedPlan, expectedManifest string) (ReviewedGroupStage, error) {
	if !validSHA256(expectedSource) || !validSHA256(approvedPlan) ||
		(expectedManifest != "" && !validSHA256(expectedManifest)) {
		return ReviewedGroupStage{}, ErrGroupStageApproval
	}
	if e := ctx.Err(); e != nil {
		return ReviewedGroupStage{}, e
	}
	src, e := openPlanSource(snapshotDir)
	if e != nil {
		return ReviewedGroupStage{}, e
	}
	defer src.root.Close()
	stage, e := openBackupRoot(stageDir, true)
	if e != nil {
		return ReviewedGroupStage{}, ErrDestination
	}
	defer stage.root.Close()
	if os.SameFile(src.identity, stage.identity) || within(src.canonical, stage.canonical) || within(stage.canonical, src.canonical) {
		return ReviewedGroupStage{}, ErrDestination
	}
	frozen, e := freezeSnapshot(ctx, src)
	if e != nil {
		return ReviewedGroupStage{}, e
	}
	defer frozen.Close()
	plan, e := planFromFrozen(ctx, src, frozen, expectedSource, nil, nil)
	if e != nil {
		return ReviewedGroupStage{}, e
	}
	if !plan.VerifyDigest() || plan.PlanSHA256 != approvedPlan {
		return ReviewedGroupStage{}, ErrGroupStageApproval
	}
	conflict := func() error {
		if e := ctx.Err(); e != nil {
			return e
		}
		return ErrGroupStageConflict
	}
	if !stageNames(stage, GroupStageFilename) {
		return ReviewedGroupStage{}, conflict()
	}
	f, e := openRegular(stage.root, GroupStageFilename)
	if e != nil {
		return ReviewedGroupStage{}, conflict()
	}
	defer f.Close()
	initial, e := f.Stat()
	if e != nil || initial.Size() <= 0 || initial.Size() > maxGroupStageBytes {
		return ReviewedGroupStage{}, conflict()
	}
	verifyIdentity := func() bool {
		held, e := f.Stat()
		named, ne := stage.root.Lstat(GroupStageFilename)
		return e == nil && ne == nil && unchanged(initial, held) && unchanged(initial, named) &&
			backupPrivateFile(f) && backupSourceFileSafe(f, held, stage.root, stage.identity) && stageNames(stage, GroupStageFilename)
	}
	if !verifyIdentity() {
		return ReviewedGroupStage{}, conflict()
	}
	body, e := io.ReadAll(contextReader{ctx, io.NewSectionReader(f, 0, initial.Size())})
	if e != nil || int64(len(body)) != initial.Size() || !verifyIdentity() {
		return ReviewedGroupStage{}, conflict()
	}
	sum := sha256.Sum256(body)
	hash := hex.EncodeToString(sum[:])
	if e = ctx.Err(); e != nil {
		return ReviewedGroupStage{}, e
	}
	if expectedManifest != "" && hash != expectedManifest {
		return ReviewedGroupStage{}, ErrGroupStageConflict
	}
	// JSON is merely an untrusted selector. Reconstruct every selected row
	// from the frozen plan, including its deterministic new ID, and require
	// identical canonical bytes. Duplicate/unknown fields, reordered/missing
	// data, names, IDs, encoding and digest changes all fail this equality.
	var received GroupStageManifest
	if e := json.Unmarshal(body, &received); e != nil || len(received.Groups) == 0 || len(received.Groups) > maxPlanPrimary {
		return ReviewedGroupStage{}, conflict()
	}
	ids := make([]string, 0, len(received.Groups))
	for _, row := range received.Groups {
		ids = append(ids, row.LegacyID)
	}
	wanted, e := groupStageBytes(plan, ids)
	if e != nil || !bytes.Equal(wanted, body) {
		return ReviewedGroupStage{}, conflict()
	}
	if e = frozen.verifySource(ctx, src); e != nil {
		return ReviewedGroupStage{}, e
	}
	again, e := digestBackupFile(ctx, f, initial.Size())
	if e != nil || again != sum || !verifyIdentity() {
		return ReviewedGroupStage{}, conflict()
	}
	if e = ctx.Err(); e != nil {
		return ReviewedGroupStage{}, e
	}
	return ReviewedGroupStage{expectedSource, approvedPlan, hash, received.Groups}, nil
}
