package legacymigration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"time"
)

const GroupStageFilename = "legacy-group-metadata-stage-v1.json"

var (
	ErrGroupStageApproval  = errors.New("explicit metadata-only scope and exact approved source/plan digests required")
	ErrGroupStageSelection = errors.New("explicit unique candidate group IDs required; no blocked or missing group can be staged")
	ErrGroupStageConflict  = errors.New("different or unverified group staging artifact exists; no overwrite")
)

// GroupStageManifest is deliberately not a profiledb file. It records only
// explicitly reviewed group metadata and a deterministic, portable ID
// mapping; no record from it becomes active automatically. The source
// snapshot remains the archive for remaining/blocked/unmapped fields. The
// future importer must check every new ID against the target store itself.
type GroupStageManifest struct {
	Schema             int                `json:"schema"`
	Kind               string             `json:"kind"`
	SourceSHA256       string             `json:"sourceSha256"`
	ApprovedPlanSHA256 string             `json:"approvedPlanSha256"`
	Groups             []GroupStageRecord `json:"groups"`
	ApplyAllowed       bool               `json:"applyAllowed"`
}

type GroupStageRecord struct {
	SourceRow string `json:"sourceRow"`
	LegacyID  string `json:"legacyId"`
	TargetID  string `json:"targetId"`
	Name      string `json:"name"`
}

// GroupStageReceipt is safe for operator stdout: no names, IDs or paths.
type GroupStageReceipt struct {
	SourceSHA256       string `json:"sourceSha256"`
	ApprovedPlanSHA256 string `json:"approvedPlanSha256"`
	ManifestSHA256     string `json:"manifestSha256"`
	ManifestBytes      int64  `json:"manifestBytes"`
	GroupCount         int    `json:"groupCount"`
	AlreadyPresent     bool   `json:"alreadyPresent"`
}

func groupStageBytes(p MigrationPlan, ids []string) ([]byte, error) {
	byID := make(map[string]GroupPlan, len(p.Groups))
	for _, g := range p.Groups {
		byID[g.LegacyID] = g
	}
	ids = slices.Clone(ids)
	slices.Sort(ids)
	m := GroupStageManifest{Schema: 1, Kind: "openbrowser-legacy-group-metadata-stage", SourceSHA256: p.SourceSHA256,
		ApprovedPlanSHA256: p.PlanSHA256, Groups: make([]GroupStageRecord, 0, len(ids))}
	seen := map[string]bool{}
	for _, id := range ids {
		g, ok := byID[id]
		if !ok || g.Disposition != MetadataCandidate || g.Payload != PlainJSON || len(g.Issues) != 0 ||
			g.LegacyID != id || g.Name == "" || g.SourceRow == "" {
			return nil, ErrGroupStageSelection
		}
		// Stable new identifier for this exact source row, independent of
		// selection order/subset. Old IDs are never reused as file paths.
		sum := sha256.Sum256([]byte("openbrowser-group-stage-v1\x00" + p.SourceSHA256 + "\x00" + g.SourceRow + "\x00" + id))
		target := hex.EncodeToString(sum[:16])
		if seen[target] {
			return nil, ErrGroupStageSelection
		}
		seen[target] = true
		m.Groups = append(m.Groups, GroupStageRecord{g.SourceRow, id, target, g.Name})
	}
	b, e := json.Marshal(m)
	if e != nil {
		return nil, ErrBackup
	}
	return append(b, '\n'), nil
}

// stageNames checks the exact dedicated target layout without enumerating or
// reading unrelated existing files. Unexpected artifacts stay untouched.
func stageNames(dst *backupRoot, names ...string) bool {
	if dst.verify() != nil {
		return false
	}
	dir, e := dst.root.Open(".")
	if e != nil {
		return false
	}
	defer dir.Close()
	entries, e := dir.ReadDir(len(names) + 1)
	if e != nil && !errors.Is(e, io.EOF) || len(entries) != len(names) {
		return false
	}
	for _, entry := range entries {
		if !slices.Contains(names, entry.Name()) {
			return false
		}
	}
	return dst.verify() == nil
}

// recheckExistingGroupStage makes repeat requests idempotent only for the
// exact same selected source, plan and record set. It never modifies bytes
// or returns success for a separate, linked, insecure or different file.
func recheckExistingGroupStage(ctx context.Context, dst *backupRoot, sum [sha256.Size]byte, size int64) error {
	conflict := func() error {
		if e := ctx.Err(); e != nil {
			return e
		}
		return ErrGroupStageConflict
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	if !stageNames(dst, GroupStageFilename) {
		return conflict()
	}
	f, e := openRegular(dst.root, GroupStageFilename)
	if e != nil {
		return conflict()
	}
	defer f.Close()
	info, e := f.Stat()
	if e != nil {
		return conflict()
	}
	verify := func() error {
		named, e := dst.root.Lstat(GroupStageFilename)
		if e != nil || !unchanged(info, named) || !backupPrivateFile(f) || !backupSourceFileSafe(f, info, dst.root, dst.identity) {
			return conflict()
		}
		digest, e := digestBackupFile(ctx, f, size)
		if e != nil || digest != sum {
			return conflict()
		}
		held, e := f.Stat()
		named, ne := dst.root.Lstat(GroupStageFilename)
		if e != nil || ne != nil || !unchanged(info, held) || !unchanged(info, named) ||
			!backupPrivateFile(f) || !backupSourceFileSafe(f, held, dst.root, dst.identity) || !stageNames(dst, GroupStageFilename) {
			return conflict()
		}
		return ctx.Err()
	}
	if e = verify(); e != nil {
		return e
	}
	// Re-read before returning a verified existing artifact. Fsync does not
	// alter contents; Windows still cannot prove directory durability.
	flush := errors.Join(f.Sync(), syncBackupRoot(dst.root))
	if e = verify(); e != nil {
		return e
	}
	if flush != nil {
		return ErrDurability
	}
	return nil
}

// StageGroupMetadata writes exactly one dedicated private metadata manifest
// for explicitly selected eligible groups. It is not migration activation
// and has no access to a current preview data store. No source directory is
// modified; no source/target directory is created or guessed here.
func StageGroupMetadata(ctx context.Context, sourceDir, destinationDir, expectedSource, approvedPlan string, groupIDs []string, confirmedMetadataOnly bool) (GroupStageReceipt, error) {
	return stageGroupMetadata(ctx, sourceDir, destinationDir, expectedSource, approvedPlan, groupIDs, confirmedMetadataOnly, nil)
}

// Private test boundary proves source mutation is rejected before publication.
func stageGroupMetadata(ctx context.Context, sourceDir, destinationDir, expectedSource, approvedPlan string, groupIDs []string, confirmedMetadataOnly bool, beforePublish func()) (GroupStageReceipt, error) {
	if !confirmedMetadataOnly || !validSHA256(expectedSource) || !validSHA256(approvedPlan) {
		return GroupStageReceipt{}, ErrGroupStageApproval
	}
	if len(groupIDs) == 0 || len(groupIDs) > maxPlanPrimary {
		return GroupStageReceipt{}, ErrGroupStageSelection
	}
	ids := make(map[string]bool, len(groupIDs))
	for _, id := range groupIDs {
		if !legacyIDPattern.MatchString(id) || ids[id] {
			return GroupStageReceipt{}, ErrGroupStageSelection
		}
		ids[id] = true
	}
	if e := ctx.Err(); e != nil {
		return GroupStageReceipt{}, e
	}
	source, e := openPlanSource(sourceDir)
	if e != nil {
		return GroupStageReceipt{}, e
	}
	defer source.root.Close()
	dst, e := openBackupRoot(destinationDir, true)
	if e != nil {
		return GroupStageReceipt{}, ErrDestination
	}
	defer dst.root.Close()
	if os.SameFile(source.identity, dst.identity) || within(source.canonical, dst.canonical) || within(dst.canonical, source.canonical) {
		return GroupStageReceipt{}, ErrDestination
	}
	frozen, e := freezeSnapshot(ctx, source)
	if e != nil {
		return GroupStageReceipt{}, e
	}
	defer frozen.Close()
	plan, e := planFromFrozen(ctx, source, frozen, expectedSource, nil, nil)
	if e != nil {
		return GroupStageReceipt{}, e
	}
	if !plan.VerifyDigest() || plan.PlanSHA256 != approvedPlan {
		return GroupStageReceipt{}, ErrGroupStageApproval
	}
	body, e := groupStageBytes(plan, groupIDs)
	if e != nil {
		return GroupStageReceipt{}, e
	}
	sum := sha256.Sum256(body)
	receipt := GroupStageReceipt{SourceSHA256: expectedSource, ApprovedPlanSHA256: approvedPlan,
		ManifestSHA256: hex.EncodeToString(sum[:]), ManifestBytes: int64(len(body)), GroupCount: len(groupIDs)}
	if stageNames(dst, GroupStageFilename) {
		if e = frozen.verifySource(ctx, source); e != nil {
			return GroupStageReceipt{}, e
		}
		e = recheckExistingGroupStage(ctx, dst, sum, int64(len(body)))
		if e != nil && !errors.Is(e, ErrDurability) {
			return GroupStageReceipt{}, e
		}
		receipt.AlreadyPresent = true
		return receipt, e
	}
	if !stageNames(dst) {
		return GroupStageReceipt{}, ErrGroupStageConflict
	}
	stage, e := newPrivateOutputStage(dst, ".legacy-group-stage-")
	if e != nil {
		return GroupStageReceipt{}, e
	}
	defer stage.finish()
	n, e := stage.file.Write(body)
	if e != nil || n != len(body) || stage.file.Sync() != nil {
		return GroupStageReceipt{}, ErrBackup
	}
	if beforePublish != nil {
		beforePublish()
	}
	if e = frozen.verifySource(ctx, source); e != nil {
		return GroupStageReceipt{}, e
	}
	info, e := stage.file.Stat()
	if e != nil || !backupSourceFileSafe(stage.file, info, dst.root, dst.identity) ||
		stage.verify(ctx, stage.name, sum, int64(len(body))) != nil {
		stage.preserve = true
		return GroupStageReceipt{}, ErrGroupStageConflict
	}
	if !stageNames(dst, stage.name) {
		// A concurrent unrelated entry or another staging process cannot
		// be cleaned up or overwritten. Our own identified temporary name
		// is still safe to remove before any publication attempt.
		return GroupStageReceipt{}, ErrGroupStageConflict
	}
	if e = ctx.Err(); e != nil {
		return GroupStageReceipt{}, e
	}
	if e = dst.root.Link(stage.name, GroupStageFilename); e != nil {
		visible, ve := dst.root.Lstat(GroupStageFilename)
		if stage.checkName(stage.name) != nil || ve == nil && os.SameFile(visible, stage.identity) {
			stage.preserve = true
			return GroupStageReceipt{}, ErrPublicationUnconfirmed
		}
		if ve == nil {
			return GroupStageReceipt{}, ErrGroupStageConflict
		}
		if !errors.Is(ve, os.ErrNotExist) || errors.Is(e, os.ErrExist) {
			stage.preserve = true
			return GroupStageReceipt{}, ErrPublicationUnconfirmed
		}
		return GroupStageReceipt{}, ErrBackup
	}
	stage.preserve = true
	confirm, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Minute)
	defer cancel()
	if stage.verify(confirm, GroupStageFilename, sum, int64(len(body))) != nil || stage.checkName(stage.name) != nil {
		return GroupStageReceipt{}, ErrPublicationUnconfirmed
	}
	// Verify both names before removing only the owned temporary link.
	if e = dst.root.Remove(stage.name); e != nil {
		return GroupStageReceipt{}, ErrPublicationUnconfirmed
	}
	syncErr := syncBackupRoot(dst.root)
	info, e = stage.file.Stat()
	if e != nil || !backupSourceFileSafe(stage.file, info, dst.root, dst.identity) ||
		!stageNames(dst, GroupStageFilename) || stage.verify(confirm, GroupStageFilename, sum, int64(len(body))) != nil {
		return GroupStageReceipt{}, ErrPublicationUnconfirmed
	}
	if syncErr != nil {
		return receipt, ErrDurability
	}
	return receipt, nil
}
