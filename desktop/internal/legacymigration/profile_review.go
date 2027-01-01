package legacymigration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
)

var (
	ErrProfileCandidate     = errors.New("selected legacy row is not an eligible active metadata-only profile")
	ErrProfileCandidatePlan = errors.New("selected legacy profile plan no longer matches reviewed digest")
)

// ReviewedProfileCandidate is a deliberately bounded row of the independently
// re-derived plan. SourceKey is a conservative, private duplicate-import
// key; without a trusted old-store namespace the same ASCII legacy ID in a
// different snapshot is still reserved. It is not an identity to clone.
type ReviewedProfileCandidate struct {
	SourceSHA256 string
	PlanSHA256   string
	SourceKey    string
	Profile      ProfilePlan
}

func canonicalSourceRow(value string) bool {
	n, e := strconv.ParseInt(value, 10, 64)
	return e == nil && strconv.FormatInt(n, 10) == value
}

func exactCandidateIssues(p ProfilePlan) bool {
	var versionIssue IssueCode
	switch p.VersionRequest {
	case "unspecified":
		versionIssue = VersionUnspecified
	case "latest_unpinned":
		versionIssue = VersionLatest
	case "unverified_label":
		versionIssue = VersionUnverified
	default:
		return false
	}
	if (p.VersionRequest == "unverified_label") != (p.VersionHint != "") || len(p.Issues) != 3 {
		return false
	}
	seen := map[IssueCode]bool{}
	for _, issue := range p.Issues {
		if seen[issue] || issue != FamilyDataUnverified && issue != OtherFieldsArchived && issue != versionIssue {
			return false
		}
		seen[issue] = true
	}
	return seen[FamilyDataUnverified] && seen[OtherFieldsArchived] && seen[versionIssue]
}

// ReviewProfileCandidate accepts only a trusted native-selected frozen
// snapshot path. The untrusted row/ID are selectors, never profile data;
// reconstruct the full reviewed plan against the exact source digest before
// selecting one active eligible plaintext row. No full payload, credentials,
// original browser directory or other files are opened or copied.
func ReviewProfileCandidate(ctx context.Context, snapshotDir, expectedSource, approvedPlan, sourceRow, legacyID string) (ReviewedProfileCandidate, error) {
	return ReviewProfileCandidateWithCheck(ctx, snapshotDir, expectedSource, approvedPlan, sourceRow, legacyID, nil)
}

// ReviewProfileCandidateWithCheck is for a trusted backend orchestration
// callback only. Hold the exact frozen source descriptor through unrelated
// read-only target verification, then prove the source again immediately
// afterwards; no stale candidate escapes if its source changes during an
// installed-generation verification. The callback must never mutate the
// old source or apply changes itself.
func ReviewProfileCandidateWithCheck(ctx context.Context, snapshotDir, expectedSource, approvedPlan, sourceRow, legacyID string, check func(ReviewedProfileCandidate) error) (ReviewedProfileCandidate, error) {
	if !validSHA256(expectedSource) || !validSHA256(approvedPlan) || !canonicalSourceRow(sourceRow) || !legacyIDPattern.MatchString(legacyID) {
		return ReviewedProfileCandidate{}, ErrProfileCandidate
	}
	if e := ctx.Err(); e != nil {
		return ReviewedProfileCandidate{}, e
	}
	source, e := openPlanSource(snapshotDir)
	if e != nil {
		return ReviewedProfileCandidate{}, e
	}
	defer source.root.Close()
	frozen, e := freezeSnapshot(ctx, source)
	if e != nil {
		return ReviewedProfileCandidate{}, e
	}
	defer frozen.Close()
	plan, e := planFromFrozen(ctx, source, frozen, expectedSource, nil, nil)
	if e != nil {
		return ReviewedProfileCandidate{}, e
	}
	if !plan.VerifyDigest() || plan.PlanSHA256 != approvedPlan {
		return ReviewedProfileCandidate{}, ErrProfileCandidatePlan
	}
	for _, p := range plan.Profiles {
		if p.SourceRow != sourceRow || p.LegacyID != legacyID {
			continue
		}
		if p.Disposition != MetadataCandidate || p.Status != "active" || p.Payload != PlainJSON ||
			p.Name == "" || (p.FamilyHint != "chromium" && p.FamilyHint != "firefox") ||
			!p.RequiresInstalledGenerationMapping || !p.RequiresBrowserDataCompatibilityReview ||
			(p.GroupLink != "none" && p.GroupLink != "linked") || (p.GroupLink == "none") != (p.LegacyGroupID == "") ||
			!exactCandidateIssues(p) {
			return ReviewedProfileCandidate{}, ErrProfileCandidate
		}
		key := sha256.Sum256([]byte("openbrowser-legacy-profile-id-v1\x00" + strings.ToLower(p.LegacyID)))
		v := ReviewedProfileCandidate{expectedSource, approvedPlan, hex.EncodeToString(key[:]), p}
		if e := ctx.Err(); e != nil {
			return ReviewedProfileCandidate{}, e
		}
		if check != nil {
			if e := check(v); e != nil {
				return ReviewedProfileCandidate{}, e
			}
		}
		if e := frozen.verifySource(ctx, source); e != nil {
			return ReviewedProfileCandidate{}, e
		}
		return v, nil
	}
	return ReviewedProfileCandidate{}, ErrProfileCandidate
}
