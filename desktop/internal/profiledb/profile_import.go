package profiledb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"runtime"
	"strconv"

	"golang.org/x/text/cases"
)

var ErrProfileImportConflict = errors.New("reviewed profile conflicts with an existing active or archived preview name; no profile imported")

// ReviewedProfileImport is trusted backend-only input. The migration boundary
// independently derives the stable, domain-separated SourceKey from the
// verified legacy ID, verifies the frozen source and review, and resolves the
// exact local installed generation. No raw source DB, old ID, browser content,
// credentials, browser settings, paths or extension data enters the store.
type ReviewedProfileImport struct {
	SourceKey           string
	SourceSHA256        string
	PlanSHA256          string
	SourceRow           string
	ReviewSHA256        string
	TargetTreeSHA256    string
	Draft               ProfileDraft
	TargetGroupRevision Revision
}

type ProfileImportStatus string

const (
	ProfileImportCreated          ProfileImportStatus = "created"
	ProfileImportPresentUnchanged ProfileImportStatus = "present_unchanged"
	ProfileImportModified         ProfileImportStatus = "modified"
	ProfileImportArchived         ProfileImportStatus = "archived"
	ProfileImportMissing          ProfileImportStatus = "missing"
)

// Status of the current imported metadata, not browser content. Replaying an
// exact or related source never creates, restores, overwrites or opens a
// browser. Historical receipt binds the original actual source, not the
// newer snapshot merely presenting the same old ID.
type ProfileImportResult struct {
	SourceSHA256       string              `json:"sourceSHA256"`
	PlanSHA256         string              `json:"planSHA256"`
	SourceRow          string              `json:"sourceRow"`
	TargetProfileID    string              `json:"targetProfileID"`
	PreviewNumber      uint64              `json:"previewNumber,omitempty"`
	Status             ProfileImportStatus `json:"status"`
	PreviouslyImported bool                `json:"previouslyImported"`
	ExactSource        bool                `json:"exactSource"`
}

type profileImportLedger map[string]profileImportProof

func (l *profileImportLedger) UnmarshalJSON(body []byte) error {
	var entries map[string]json.RawMessage
	if e := json.Unmarshal(body, &entries); e != nil || len(entries) == 0 || len(entries) > maxRows {
		return ErrCorrupt
	}
	values := make(profileImportLedger, len(entries))
	// Explicit presence matters for a zero revision (ungrouped source).
	// Unknown, missing, null and case-variant keys are never normalized.
	for key, raw := range entries {
		var fields map[string]json.RawMessage
		if e := json.Unmarshal(raw, &fields); e != nil || (len(fields) != 9 && len(fields) != 10) {
			return ErrCorrupt
		}
		for _, name := range []string{"sourceSHA256", "planSHA256", "sourceRow", "reviewSHA256", "targetTreeSHA256", "targetProfileID", "initialDataDirID", "initialDraftSHA256", "targetGroupRevision"} {
			v, ok := fields[name]
			if !ok || bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
				return ErrCorrupt
			}
		}
		if len(fields) == 10 {
			if _, ok := fields["previewNumber"]; !ok {
				return ErrCorrupt
			}
		}
		var proof profileImportProof
		if e := json.Unmarshal(raw, &proof); e != nil {
			return ErrCorrupt
		}
		values[key] = proof
	}
	*l = values
	return nil
}

type profileImportProof struct {
	SourceSHA256        string   `json:"sourceSHA256"`
	PlanSHA256          string   `json:"planSHA256"`
	SourceRow           string   `json:"sourceRow"`
	ReviewSHA256        string   `json:"reviewSHA256"`
	TargetTreeSHA256    string   `json:"targetTreeSHA256"`
	TargetProfileID     string   `json:"targetProfileID"`
	InitialDataDirID    string   `json:"initialDataDirID"`
	InitialDraftSHA256  string   `json:"initialDraftSHA256"`
	TargetGroupRevision Revision `json:"targetGroupRevision"`
	PreviewNumber       uint64   `json:"previewNumber,omitempty"`
}

func validImportSource(key, source, plan, row string) bool {
	n, e := strconv.ParseInt(row, 10, 64)
	return kernelDigestPattern.MatchString(key) && kernelDigestPattern.MatchString(source) && kernelDigestPattern.MatchString(plan) && e == nil && strconv.FormatInt(n, 10) == row
}
func profileImportDraftSHA(d ProfileDraft) string {
	// Fixed scalar DTO, canonical field order, no externally supplied maps.
	// Only the checksum is retained after the imported profile is removed.
	body, _ := json.Marshal(d)
	hash := sha256.Sum256(append([]byte("openbrowser-preview-import-profile-draft-v1\x00"), body...))
	return hex.EncodeToString(hash[:])
}
func profileImportProofFor(v ReviewedProfileImport, p Profile) profileImportProof {
	return profileImportProof{SourceSHA256: v.SourceSHA256, PlanSHA256: v.PlanSHA256, SourceRow: v.SourceRow, ReviewSHA256: v.ReviewSHA256, TargetTreeSHA256: v.TargetTreeSHA256, TargetProfileID: p.ID, InitialDataDirID: p.DataDirID, InitialDraftSHA256: profileImportDraftSHA(p.ProfileDraft), TargetGroupRevision: v.TargetGroupRevision, PreviewNumber: p.PreviewNumber}
}
func copyProfileImports(old profileImportLedger) profileImportLedger {
	if len(old) == 0 {
		return nil
	}
	result := make(profileImportLedger, len(old))
	for k, p := range old {
		result[k] = p
	}
	return result
}
func (s snapshot) previouslyImportedProfileID(id string) bool {
	for _, p := range s.ProfileImports {
		if p.TargetProfileID == id {
			return true
		}
	}
	return false
}

func (s snapshot) validateProfileImports() bool {
	if len(s.ProfileImports) > maxRows {
		return false
	}
	if len(s.ProfileImports) == 0 {
		return true
	}
	owners := make(map[string]string, len(s.Profiles))
	for id, p := range s.Profiles {
		owners[p.DataDirID] = id
	}
	groupIDs := make(map[string]bool, len(s.Groups))
	for id := range s.Groups {
		groupIDs[id] = true
	}
	for _, p := range s.GroupImports {
		for _, g := range p.Groups {
			groupIDs[g.ID] = true
		}
	}
	targets := map[string]bool{}
	initials := map[string]bool{}
	for key, proof := range s.ProfileImports {
		id, dir := proof.TargetProfileID, proof.InitialDataDirID
		if !validImportSource(key, proof.SourceSHA256, proof.PlanSHA256, proof.SourceRow) || !kernelDigestPattern.MatchString(proof.ReviewSHA256) || !kernelDigestPattern.MatchString(proof.TargetTreeSHA256) || !kernelDigestPattern.MatchString(proof.InitialDraftSHA256) || proof.TargetGroupRevision > maxRevisions || !idPattern.MatchString(id) || !idPattern.MatchString(dir) || id == dir || targets[id] || initials[dir] || targets[dir] || initials[id] || groupIDs[id] || owners[id] != "" || s.RetiredDataDirs[id] || groupIDs[dir] {
			return false
		}
		targets[id], initials[dir] = true, true
		p, exists := s.Profiles[id]
		if !exists || p.DataDirID != dir {
			if !s.RetiredDataDirs[dir] || owners[dir] != "" {
				return false
			}
		} else if owners[dir] != id {
			return false
		}
		if exists && p.Revision == 1 {
			if p.DataDirID != dir || profileImportDraftSHA(p.ProfileDraft) != proof.InitialDraftSHA256 || p.Archived || p.Favorite || p.Remark != "" || bool(p.OpenBlankPage) {
				return false
			}
			if p.GroupID == "" && proof.TargetGroupRevision != 0 || p.GroupID != "" && proof.TargetGroupRevision == 0 {
				return false
			}
		}
	}
	return true
}
func (s snapshot) profileImportResult(proof profileImportProof, source, plan, row string, previous bool) ProfileImportResult {
	r := ProfileImportResult{SourceSHA256: proof.SourceSHA256, PlanSHA256: proof.PlanSHA256, SourceRow: proof.SourceRow, TargetProfileID: proof.TargetProfileID, PreviewNumber: proof.PreviewNumber, PreviouslyImported: previous, ExactSource: proof.SourceSHA256 == source && proof.PlanSHA256 == plan && proof.SourceRow == row}
	p, exists := s.Profiles[proof.TargetProfileID]
	switch {
	case !exists:
		r.Status = ProfileImportMissing
	case p.Archived:
		r.Status = ProfileImportArchived
	case p.Revision == 1 && p.DataDirID == proof.InitialDataDirID && profileImportDraftSHA(p.ProfileDraft) == proof.InitialDraftSHA256:
		r.Status = ProfileImportPresentUnchanged
		if !previous {
			r.Status = ProfileImportCreated
		}
	default:
		r.Status = ProfileImportModified
	}
	return r
}

// InspectReviewedProfileImport returns an authoritative historic receipt and
// current metadata state. The source key deliberately survives snapshot
// changes, target rename/delete and newer installed generations. No need to
// choose a new mapping merely to see that a source was already imported.
func (s *Store) InspectReviewedProfileImport(sourceKey, sourceSHA256, planSHA256, sourceRow string) (ProfileImportResult, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !validImportSource(sourceKey, sourceSHA256, planSHA256, sourceRow) {
		return ProfileImportResult{}, false, ErrInvalid
	}
	if e := s.checkState(); e != nil {
		return ProfileImportResult{}, false, e
	}
	prior, ok := s.state.ProfileImports[sourceKey]
	if !ok {
		return ProfileImportResult{}, false, nil
	}
	return s.state.profileImportResult(prior, sourceSHA256, planSHA256, sourceRow, true), true, nil
}

// ApplyReviewedProfileImportContext creates exactly one new metadata-only
// profile and its permanent source receipt in one atomic state commit. Prior
// source keys are never reapplied, even if the previous profile was renamed,
// migrated to a newer kernel, archived or deleted. The supplied group revision
// protects the explicit mapping. A name conflict is a refusal, not a merge.
func (s *Store) ApplyReviewedProfileImportContext(ctx context.Context, v ReviewedProfileImport) (ProfileImportResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx == nil || !validImportSource(v.SourceKey, v.SourceSHA256, v.PlanSHA256, v.SourceRow) {
		return ProfileImportResult{}, ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return ProfileImportResult{}, e
	}
	if e := s.checkState(); e != nil {
		return ProfileImportResult{}, e
	}
	if prior, ok := s.state.ProfileImports[v.SourceKey]; ok {
		return s.state.profileImportResult(prior, v.SourceSHA256, v.PlanSHA256, v.SourceRow, true), nil
	}
	if !kernelDigestPattern.MatchString(v.ReviewSHA256) || !kernelDigestPattern.MatchString(v.TargetTreeSHA256) || !validDraft(v.Draft) {
		return ProfileImportResult{}, ErrInvalid
	}
	if len(s.state.ProfileImports) >= maxRows {
		return ProfileImportResult{}, ErrCapacity
	}
	if v.Draft.GroupID == "" {
		if v.TargetGroupRevision != 0 {
			return ProfileImportResult{}, ErrInvalid
		}
	} else {
		if !validRevision(v.TargetGroupRevision) {
			return ProfileImportResult{}, ErrInvalid
		}
		current, ok := s.state.Groups[v.Draft.GroupID]
		if !ok {
			return ProfileImportResult{}, ErrNotFound
		}
		if current.Revision != v.TargetGroupRevision {
			return ProfileImportResult{}, ErrStale
		}
	}
	fold := cases.Fold()
	name := sameGroupNameKey(fold, v.Draft.Name)
	for _, p := range s.state.Profiles {
		if sameGroupNameKey(fold, p.Name) == name {
			return ProfileImportResult{}, ErrProfileImportConflict
		}
	}
	p, e := s.createProfileLocked(ctx, v.Draft, &v, InitialProfileSettings{})
	if e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return ProfileImportResult{}, e
	}
	proof, ok := s.state.ProfileImports[v.SourceKey]
	actual, exists := s.state.Profiles[p.ID]
	if !ok || !exists || proof != profileImportProofFor(v, p) || !sameProfile(actual, p) || p.Revision != 1 || p.Archived || p.Favorite || p.Remark != "" || bool(p.OpenBlankPage) {
		s.invalid = true
		return ProfileImportResult{}, ErrPublicationUnconfirmed
	}
	r := s.state.profileImportResult(proof, v.SourceSHA256, v.PlanSHA256, v.SourceRow, false)
	if r.Status != ProfileImportCreated || !r.ExactSource {
		s.invalid = true
		return ProfileImportResult{}, ErrPublicationUnconfirmed
	}
	// Windows does not provide the same portable directory-fsync proof as
	// POSIX. Confirmed visible new publication is not power-loss durability.
	if e == nil && runtime.GOOS == "windows" {
		e = ErrDurabilityUncertain
	}
	return r, e
}
