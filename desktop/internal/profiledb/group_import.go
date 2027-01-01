package profiledb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"runtime"
	"slices"
	"strings"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

var (
	ErrGroupImportConflict         = errors.New("reviewed groups conflict with existing or previously reserved project metadata; no groups imported")
	ErrGroupImportUnprovenExisting = errors.New("exact group already exists without matching import receipt; no groups imported")
)

// GroupImportDraft is trusted backend input only: the desktop boundary
// must independently verify the native-selected legacy snapshot and stage.
type GroupImportDraft struct {
	ID   string
	Name string
}

type ReviewedGroupBatch struct {
	SourceSHA256   string
	PlanSHA256     string
	ManifestSHA256 string
	Groups         []GroupImportDraft
}

type GroupImportStatus string

const (
	GroupImportCreated          GroupImportStatus = "created"
	GroupImportPresentUnchanged GroupImportStatus = "present_unchanged"
	GroupImportModified         GroupImportStatus = "modified"
	GroupImportMissing          GroupImportStatus = "missing"
)

type GroupImportRowResult struct {
	ID     string            `json:"id"`
	Status GroupImportStatus `json:"status"`
}

type GroupImportResult struct {
	SourceSHA256      string                 `json:"sourceSHA256"`
	PlanSHA256        string                 `json:"planSHA256"`
	ManifestSHA256    string                 `json:"manifestSHA256"`
	GroupCount        int                    `json:"groupCount"`
	Created           int                    `json:"created"`
	PreviouslyApplied bool                   `json:"previouslyApplied"`
	Groups            []GroupImportRowResult `json:"groups"`
}

// Preserve historic application proof even when a user subsequently renames
// or deletes a group. Names are represented by exact SHA-256, not retained
// as extra plaintext after deletion. Hashes are local checksums, not
// authentication or a substitute for the native verified review.
// A legacy snapshot may omit the optional ledger, but explicitly malformed
// null/empty history must never be normalized to "no prior receipts" on
// reopen. The custom decoder preserves the enclosing strict JSON contract.
type groupImportLedger map[string]groupImportProof

func (l *groupImportLedger) UnmarshalJSON(body []byte) error {
	var m map[string]groupImportProof
	d := json.NewDecoder(bytes.NewReader(body))
	d.DisallowUnknownFields()
	if e := d.Decode(&m); e != nil || len(m) == 0 {
		return ErrCorrupt
	}
	*l = groupImportLedger(m)
	return nil
}

type groupImportProof struct {
	SourceSHA256 string                `json:"sourceSHA256"`
	PlanSHA256   string                `json:"planSHA256"`
	Groups       []groupImportRowProof `json:"groups"`
}
type groupImportRowProof struct {
	ID         string `json:"id"`
	NameSHA256 string `json:"nameSHA256"`
}

func groupNameHash(name string) string {
	sum := sha256.Sum256([]byte(name))
	return hex.EncodeToString(sum[:])
}

func copyGroupImports(old groupImportLedger) groupImportLedger {
	if len(old) == 0 {
		return nil
	}
	result := make(groupImportLedger, len(old))
	for id, proof := range old {
		proof.Groups = slices.Clone(proof.Groups)
		result[id] = proof
	}
	return result
}

func (s snapshot) previouslyImportedGroupID(id string) bool {
	for _, p := range s.GroupImports {
		for _, g := range p.Groups {
			if g.ID == id {
				return true
			}
		}
	}
	return false
}

func (s snapshot) validateGroupImports() bool {
	if len(s.GroupImports) == 0 {
		return true
	}
	if len(s.GroupImports) > maxRows {
		return false
	}
	seen := map[string]bool{}
	profileIDs := map[string]bool{}
	for _, p := range s.Profiles {
		profileIDs[p.ID], profileIDs[p.DataDirID] = true, true
	}
	for manifest, proof := range s.GroupImports {
		if !kernelDigestPattern.MatchString(manifest) || !kernelDigestPattern.MatchString(proof.SourceSHA256) ||
			!kernelDigestPattern.MatchString(proof.PlanSHA256) || len(proof.Groups) == 0 || len(proof.Groups) > maxRows-len(seen) {
			return false
		}
		previous := ""
		for _, row := range proof.Groups {
			if !idPattern.MatchString(row.ID) || !kernelDigestPattern.MatchString(row.NameSHA256) ||
				row.ID <= previous || seen[row.ID] || profileIDs[row.ID] || s.RetiredDataDirs[row.ID] {
				return false
			}
			previous = row.ID
			seen[row.ID] = true
		}
	}
	return true
}

func checkedGroupBatch(batch ReviewedGroupBatch) (groupImportProof, error) {
	if !kernelDigestPattern.MatchString(batch.SourceSHA256) || !kernelDigestPattern.MatchString(batch.PlanSHA256) ||
		!kernelDigestPattern.MatchString(batch.ManifestSHA256) || len(batch.Groups) == 0 || len(batch.Groups) > maxRows {
		return groupImportProof{}, ErrInvalid
	}
	p := groupImportProof{SourceSHA256: batch.SourceSHA256, PlanSHA256: batch.PlanSHA256, Groups: make([]groupImportRowProof, 0, len(batch.Groups))}
	for _, draft := range batch.Groups {
		if !idPattern.MatchString(draft.ID) || !validName(draft.Name) {
			return groupImportProof{}, ErrInvalid
		}
		p.Groups = append(p.Groups, groupImportRowProof{draft.ID, groupNameHash(draft.Name)})
	}
	slices.SortFunc(p.Groups, func(a, b groupImportRowProof) int { return strings.Compare(a.ID, b.ID) })
	for i := 1; i < len(p.Groups); i++ {
		if p.Groups[i].ID == p.Groups[i-1].ID {
			return groupImportProof{}, ErrInvalid
		}
	}
	return p, nil
}

func sameGroupImportProof(a, b groupImportProof) bool {
	return a.SourceSHA256 == b.SourceSHA256 && a.PlanSHA256 == b.PlanSHA256 && slices.Equal(a.Groups, b.Groups)
}

func groupImportResultFor(state snapshot, batch ReviewedGroupBatch, previous bool) GroupImportResult {
	r := GroupImportResult{SourceSHA256: batch.SourceSHA256, PlanSHA256: batch.PlanSHA256,
		ManifestSHA256: batch.ManifestSHA256, GroupCount: len(batch.Groups), PreviouslyApplied: previous,
		Groups: make([]GroupImportRowResult, 0, len(batch.Groups))}
	for _, draft := range batch.Groups {
		g, exists := state.Groups[draft.ID]
		status := GroupImportMissing
		if exists {
			if g.Name == draft.Name && g.Revision == 1 {
				status = GroupImportPresentUnchanged
				if !previous {
					status = GroupImportCreated
					r.Created++
				}
			} else {
				status = GroupImportModified
			}
		}
		r.Groups = append(r.Groups, GroupImportRowResult{draft.ID, status})
	}
	return r
}

func sameGroupNameKey(fold cases.Caser, name string) string {
	return norm.NFC.String(fold.String(norm.NFC.String(strings.TrimSpace(name))))
}

// ApplyReviewedGroupBatchContext publishes all reviewed group names and the
// immutable provenance receipt in the SAME atomic profile state transaction.
// No existing group/profile/data directory is overwritten, merged, renamed,
// restored or modified. A replay of an exact proven previous import reports
// current rows without writing, including any modified or missing groups.
func (s *Store) ApplyReviewedGroupBatchContext(ctx context.Context, batch ReviewedGroupBatch) (GroupImportResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx == nil {
		return GroupImportResult{}, ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return GroupImportResult{}, e
	}
	batch.Groups = slices.Clone(batch.Groups)
	proof, e := checkedGroupBatch(batch)
	if e != nil {
		return GroupImportResult{}, e
	}
	if e = s.checkState(); e != nil {
		return GroupImportResult{}, e
	}
	if prior, exists := s.state.GroupImports[batch.ManifestSHA256]; exists {
		if !sameGroupImportProof(prior, proof) {
			return GroupImportResult{}, ErrGroupImportConflict
		}
		if e = ctx.Err(); e != nil {
			return GroupImportResult{}, e
		}
		return groupImportResultFor(s.state, batch, true), nil
	}

	if len(batch.Groups) > maxRows-len(s.state.Groups) {
		return GroupImportResult{}, ErrCapacity
	}
	reservedIDs := make(map[string]bool)
	provenanceCount := 0
	for _, p := range s.state.GroupImports {
		for _, g := range p.Groups {
			reservedIDs[g.ID] = true
			provenanceCount++
		}
	}
	if len(batch.Groups) > maxRows-provenanceCount || len(s.state.GroupImports) >= maxRows {
		return GroupImportResult{}, ErrCapacity
	}
	for _, p := range s.state.Profiles {
		reservedIDs[p.ID], reservedIDs[p.DataDirID] = true, true
	}
	for _, p := range s.state.ProfileImports {
		reservedIDs[p.TargetProfileID] = true
	}
	for id := range s.state.RetiredDataDirs {
		reservedIDs[id] = true
	}
	for _, candidate := range s.generations {
		reservedIDs[candidate.dataDirID] = true
	}
	// Never merge same-name groups, including Unicode case/normalization
	// equivalent or boundary-space variants. Existing duplicate names remain
	// exactly as they were; only new collisions are refused.
	fold := cases.Fold()
	names := make(map[string]bool, len(s.state.Groups)+len(batch.Groups))
	for _, g := range s.state.Groups {
		names[sameGroupNameKey(fold, g.Name)] = true
	}
	for _, draft := range batch.Groups {
		if g, exists := s.state.Groups[draft.ID]; exists {
			if g.Name == draft.Name && g.Revision == 1 {
				return GroupImportResult{}, ErrGroupImportUnprovenExisting
			}
			return GroupImportResult{}, ErrGroupImportConflict
		}
		name := sameGroupNameKey(fold, draft.Name)
		if reservedIDs[draft.ID] || names[name] {
			return GroupImportResult{}, ErrGroupImportConflict
		}
		reservedIDs[draft.ID], names[name] = true, true
	}
	if e = ctx.Err(); e != nil {
		return GroupImportResult{}, e
	}
	next := s.state.copy()
	for _, draft := range batch.Groups {
		next.Groups[draft.ID] = Group{ID: draft.ID, Name: draft.Name, Revision: 1}
	}
	if next.GroupImports == nil {
		next.GroupImports = make(groupImportLedger)
	}
	next.GroupImports[batch.ManifestSHA256] = proof
	e = s.commitContext(ctx, next, nil)
	if e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return GroupImportResult{}, e
	}
	// commitContext already checks exact authoritative bytes and identity
	// after rename. Confirm the retained state contains this receipt and
	// all intended new rows before returning a positive result.
	publishedProof, exists := s.state.GroupImports[batch.ManifestSHA256]
	r := groupImportResultFor(s.state, batch, false)
	if !exists || !sameGroupImportProof(publishedProof, proof) || r.Created != len(batch.Groups) {
		s.invalid = true
		return GroupImportResult{}, ErrPublicationUnconfirmed
	}
	// Windows' existing native root-relative rename has no portable
	// directory flush primitive (syncDir is a no-op there). This new
	// import operation reports confirmed visibility, not power-loss
	// durability. A separately proven replay is read-only, not a new
	// publication, and therefore does not imply any historical flush.
	if e == nil && runtime.GOOS == "windows" {
		e = ErrDurabilityUncertain
	}
	return r, e
}
