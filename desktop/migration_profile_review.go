package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

var (
	errMigrationProfileTicket      = errors.New("reviewed profile selection expired or changed; review the exact source again")
	errMigrationProfileMapping     = errors.New("explicit valid target name, group revision and exact verified matching-family installed generation required")
	errMigrationProfilePrerelease  = errors.New("explicit preview or unknown release acceptance required")
	errMigrationProfileUnconfirmed = errors.New("legacy profile import receipt could not be confirmed; reconcile before retrying")
	migrationProfileIDPattern      = regexp.MustCompile(`^[0-9a-f]{32}$`)
	migrationProfileDigestPattern  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	migrationProfileVersionPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$`)
)

// The renderer may specify only this new local metadata and an existing
// explicitly selected installed generation. No raw legacy payload/source
// path, profile directory, browser identity or runtime configuration.
type MigrationProfileTargetSelection struct {
	Name             string `json:"name"`
	GroupID          string `json:"groupId"`
	GroupRevision    uint64 `json:"groupRevision"`
	Kernel           string `json:"kernel"`
	Tag              string `json:"tag"`
	SHA256           string `json:"sha256"`
	AcceptPrerelease bool   `json:"acceptPrerelease"`
}

type MigrationProfileReviewedTarget struct {
	Name             string `json:"name"`
	GroupID          string `json:"groupId"`
	GroupName        string `json:"groupName"`
	GroupRevision    uint64 `json:"groupRevision"`
	Family           string `json:"family"`
	Kernel           string `json:"kernel"`
	Tag              string `json:"tag"`
	SHA256           string `json:"sha256"`
	TreeSHA256       string `json:"treeSHA256"`
	PrereleaseKnown  bool   `json:"prereleaseKnown"`
	Prerelease       bool   `json:"prerelease"`
	AcceptPrerelease bool   `json:"acceptPrerelease"`
}

type MigrationProfileReview struct {
	Ticket         string                         `json:"ticket"`
	ReviewSHA256   string                         `json:"reviewSHA256"`
	SourceSHA256   string                         `json:"sourceSHA256"`
	PlanSHA256     string                         `json:"planSHA256"`
	SourceRow      string                         `json:"sourceRow"`
	LegacyID       string                         `json:"legacyId"`
	SourceName     string                         `json:"sourceName"`
	FamilyHint     string                         `json:"familyHint"`
	VersionRequest string                         `json:"versionRequest"`
	VersionHint    string                         `json:"versionHint"`
	LegacyGroupID  string                         `json:"legacyGroupId"`
	GroupLink      string                         `json:"groupLink"`
	Target         MigrationProfileReviewedTarget `json:"target"`
}

type MigrationProfileApplyResult struct {
	SourceSHA256        string `json:"sourceSHA256"`
	PlanSHA256          string `json:"planSHA256"`
	SourceRow           string `json:"sourceRow"`
	TargetProfileID     string `json:"targetProfileId"`
	PreviewNumber       uint64 `json:"previewNumber,omitempty"`
	Status              string `json:"status"`
	PreviouslyImported  bool   `json:"previouslyImported"`
	ExactSource         bool   `json:"exactSource"`
	DurabilityUncertain bool   `json:"durabilityUncertain"`
}

type MigrationProfileReviewSelection struct {
	Review   *MigrationProfileReview      `json:"review,omitempty"`
	Previous *MigrationProfileApplyResult `json:"previous,omitempty"`
}
type MigrationProfileInspectResult struct {
	Found    bool                         `json:"found"`
	Previous *MigrationProfileApplyResult `json:"previous,omitempty"`
}
type migrationProfileTicket struct {
	source    migrationPlanSource
	review    MigrationProfileReview
	sourceKey string
	expires   time.Time
}

func migrationProfileBoundaryError(e error) error {
	return previewBoundaryError(e, errPreviewMigrationUnavailable,
		errMigrationProfileTicket, errMigrationProfileMapping, errMigrationProfilePrerelease, errMigrationProfileUnconfirmed,
		legacymigration.ErrProfileCandidate, legacymigration.ErrSnapshotRequired, legacymigration.ErrPlanCapacity,
		legacymigration.ErrSourceChanged, legacymigration.ErrIntegrity, legacymigration.ErrSchema,
		legacymigration.ErrSnapshotDigestMismatch, legacymigration.ErrProfileCandidatePlan,
		profiledb.ErrInvalid, profiledb.ErrClosed, profiledb.ErrBusy, profiledb.ErrCorrupt, profiledb.ErrCapacity,
		profiledb.ErrNotFound, profiledb.ErrStale, profiledb.ErrProfileImportConflict, profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain)
}

func validMigrationProfileTarget(choice MigrationProfileTargetSelection) bool {
	return len(choice.Name) <= 400 && utf8.ValidString(choice.Name) && strings.TrimSpace(choice.Name) != "" && utf8.RuneCountInString(choice.Name) <= 100 &&
		strings.IndexFunc(choice.Name, unicode.IsControl) < 0 &&
		((choice.GroupID == "" && choice.GroupRevision == 0) || (migrationProfileIDPattern.MatchString(choice.GroupID) && choice.GroupRevision > 0 && choice.GroupRevision <= 1<<53-1)) &&
		migrationProfileDigestPattern.MatchString(choice.SHA256) && migrationProfileVersionPattern.MatchString(choice.Tag) &&
		strings.ContainsAny(choice.Tag, "0123456789") && !strings.Contains(choice.Tag, "..")
}

// Requires kernelTasks.mu. An in-progress exact installation may already
// expose its target tree before the install's durability result is known.
func migrationTargetUnavailableLocked(t *kernelTasks, ref kernels.InstallRef) bool {
	if t.store == nil {
		return true
	}
	if _, ok := t.store.(verifiedInstallStore); !ok {
		return true
	}
	if _, blocked := t.blocked[ref]; blocked {
		return true
	}
	for _, job := range t.jobs {
		if job.ref != ref {
			continue
		}
		switch job.status.State {
		case "downloading", "installing", "cancelling", "published_unconfirmed", "publication_unconfirmed":
			return true
		}
	}
	return false
}

func (a *App) migrationTargetVerifier(ref kernels.InstallRef) (verifiedInstallStore, error) {
	t := a.tasks
	t.mu.Lock()
	defer t.mu.Unlock()
	if migrationTargetUnavailableLocked(t, ref) {
		return nil, errMigrationProfileMapping
	}
	return t.store.(verifiedInstallStore), nil
}

func (a *App) migrationProfileTarget(ctx context.Context, store *profiledb.Store, family string, choice MigrationProfileTargetSelection) (MigrationProfileReviewedTarget, error) {
	if !validMigrationProfileTarget(choice) {
		return MigrationProfileReviewedTarget{}, errMigrationProfileMapping
	}
	kernel, e := familyKernel(family)
	if e != nil || string(kernel) != choice.Kernel {
		return MigrationProfileReviewedTarget{}, errMigrationProfileMapping
	}
	var groupName string
	if choice.GroupID != "" {
		g, e := store.GetGroup(choice.GroupID)
		if e != nil {
			return MigrationProfileReviewedTarget{}, e
		}
		if g.Revision != choice.GroupRevision {
			return MigrationProfileReviewedTarget{}, profiledb.ErrStale
		}
		groupName = g.Name
	}
	// Use the already-open native inventory. Do not initialize a new
	// kernel cache/store or activate network access merely to review.
	// No automatic installation, lookup by old label, launch or pin change.
	ref := kernels.InstallRef{Kernel: kernel, SHA256: choice.SHA256}
	verifier, e := a.migrationTargetVerifier(ref)
	if e != nil {
		return MigrationProfileReviewedTarget{}, e
	}
	v, e := verifier.Verify(ctx, ref)
	if e != nil {
		return MigrationProfileReviewedTarget{}, e
	}
	if v.Ref != ref || v.Tag != choice.Tag || v.Platform != kernels.HostPlatform() || v.Integrity != "verified" ||
		!migrationProfileDigestPattern.MatchString(v.TreeSHA256) {
		return MigrationProfileReviewedTarget{}, errMigrationProfileMapping
	}
	if (v.Prerelease || !v.PrereleaseKnown || strings.Contains(v.Tag, "-")) && !choice.AcceptPrerelease {
		return MigrationProfileReviewedTarget{}, errMigrationProfilePrerelease
	}
	if _, e = a.migrationTargetVerifier(ref); e != nil {
		return MigrationProfileReviewedTarget{}, e
	}
	if e = ctx.Err(); e != nil {
		return MigrationProfileReviewedTarget{}, e
	}
	return MigrationProfileReviewedTarget{Name: choice.Name, GroupID: choice.GroupID, GroupName: groupName, GroupRevision: choice.GroupRevision,
		Family: family, Kernel: string(kernel), Tag: v.Tag, SHA256: v.Ref.SHA256, TreeSHA256: v.TreeSHA256, PrereleaseKnown: v.PrereleaseKnown,
		Prerelease: v.Prerelease, AcceptPrerelease: choice.AcceptPrerelease}, nil
}

func profileReviewProjection(v legacymigration.ReviewedProfileCandidate, target MigrationProfileReviewedTarget) (MigrationProfileReview, error) {
	p := v.Profile
	r := MigrationProfileReview{SourceSHA256: v.SourceSHA256, PlanSHA256: v.PlanSHA256, SourceRow: p.SourceRow, LegacyID: p.LegacyID,
		SourceName: p.Name, FamilyHint: p.FamilyHint, VersionRequest: p.VersionRequest, VersionHint: p.VersionHint,
		LegacyGroupID: p.LegacyGroupID, GroupLink: p.GroupLink, Target: target}
	body, e := json.Marshal(r)
	if e != nil {
		return MigrationProfileReview{}, errMigrationProfileUnconfirmed
	}
	sum := sha256.Sum256(body)
	r.ReviewSHA256 = hex.EncodeToString(sum[:])
	return r, nil
}

func migrationProfileChoice(v MigrationProfileReviewedTarget) MigrationProfileTargetSelection {
	return MigrationProfileTargetSelection{Name: v.Name, GroupID: v.GroupID, GroupRevision: v.GroupRevision,
		Kernel: v.Kernel, Tag: v.Tag, SHA256: v.SHA256, AcceptPrerelease: v.AcceptPrerelease}
}

func sameMigrationProfileReview(a, b MigrationProfileReview) bool {
	a.Ticket, b.Ticket = "", ""
	return a == b
}

func migrationProfileReceipt(r profiledb.ProfileImportResult, wantedSource, wantedPlan, wantedRow string, uncertain bool) (MigrationProfileApplyResult, error) {
	// Only a confirmed publication/readback or independently observed
	// persistent previous source receipt may leave the native boundary.
	status := string(r.Status)
	row, rowErr := strconv.ParseInt(r.SourceRow, 10, 64)
	if !migrationProfileDigestPattern.MatchString(r.SourceSHA256) || !migrationProfileDigestPattern.MatchString(r.PlanSHA256) ||
		!migrationProfileIDPattern.MatchString(r.TargetProfileID) || r.PreviewNumber > 1<<53-1 || rowErr != nil || strconv.FormatInt(row, 10) != r.SourceRow {
		return MigrationProfileApplyResult{}, errMigrationProfileUnconfirmed
	}
	exact := r.SourceSHA256 == wantedSource && r.PlanSHA256 == wantedPlan && r.SourceRow == wantedRow
	if r.ExactSource != exact {
		return MigrationProfileApplyResult{}, errMigrationProfileUnconfirmed
	}
	if r.PreviouslyImported {
		if uncertain || status != "present_unchanged" && status != "modified" && status != "archived" && status != "missing" {
			return MigrationProfileApplyResult{}, errMigrationProfileUnconfirmed
		}
	} else if status != "created" || !exact || r.PreviewNumber == 0 {
		return MigrationProfileApplyResult{}, errMigrationProfileUnconfirmed
	}
	return MigrationProfileApplyResult{SourceSHA256: r.SourceSHA256, PlanSHA256: r.PlanSHA256, SourceRow: r.SourceRow,
		TargetProfileID: r.TargetProfileID, PreviewNumber: r.PreviewNumber, Status: status, PreviouslyImported: r.PreviouslyImported,
		ExactSource: r.ExactSource, DurabilityUncertain: uncertain}, nil
}

// The normal preview inventory owns Store initialization. Neither a source
// review nor prior reconciliation should implicitly create a preview data
// root just because an untrusted caller requested a candidate review.
func (a *App) migrationOpenedProfileStore() (*profiledb.Store, error) {
	a.profiles.mu.Lock()
	defer a.profiles.mu.Unlock()
	if a.profiles.store == nil {
		return nil, errPreviewMigrationUnavailable
	}
	return a.profiles.store, nil
}

// InspectPreviewMigrationProfile rechecks a native-selected candidate's
// stable historical provenance without any new target choice, kernel
// verification, ticket, or creation. The normal metadata inventory must
// already have opened the preview Store; inspection never creates it.
func (a *App) InspectPreviewMigrationProfile(expectedSourceSHA256, expectedPlanSHA256, sourceRow, legacyID string) (MigrationProfileInspectResult, error) {
	if e := a.ctx.Err(); e != nil {
		return MigrationProfileInspectResult{}, migrationProfileBoundaryError(e)
	}
	s := a.migration
	s.mu.Lock()
	if s.busy {
		s.mu.Unlock()
		return MigrationProfileInspectResult{}, errMigrationProfileTicket
	}
	s.groupTicket, s.profileTicket = nil, nil
	if s.source == nil || !time.Now().Before(s.source.expires) || s.source.sourceSHA256 != expectedSourceSHA256 || s.source.planSHA256 != expectedPlanSHA256 {
		s.mu.Unlock()
		return MigrationProfileInspectResult{}, errMigrationProfileTicket
	}
	source := *s.source
	s.busy = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.busy = false; s.mu.Unlock() }()
	ctx, cancel := context.WithDeadline(a.ctx, source.expires)
	defer cancel()
	store, e := a.migrationOpenedProfileStore()
	if e != nil {
		return MigrationProfileInspectResult{}, e
	}
	var prior profiledb.ProfileImportResult
	var exists bool
	v, e := legacymigration.ReviewProfileCandidateWithCheck(ctx, source.directory, source.sourceSHA256, source.planSHA256, sourceRow, legacyID,
		func(candidate legacymigration.ReviewedProfileCandidate) error {
			var e error
			prior, exists, e = store.InspectReviewedProfileImport(candidate.SourceKey, candidate.SourceSHA256, candidate.PlanSHA256, candidate.Profile.SourceRow)
			return e
		})
	if e != nil {
		return MigrationProfileInspectResult{}, migrationProfileBoundaryError(e)
	}
	if !exists {
		return MigrationProfileInspectResult{Found: false}, nil
	}
	r, e := migrationProfileReceipt(prior, v.SourceSHA256, v.PlanSHA256, v.Profile.SourceRow, false)
	if e != nil || !r.PreviouslyImported {
		return MigrationProfileInspectResult{}, errMigrationProfileUnconfirmed
	}
	return MigrationProfileInspectResult{Found: true, Previous: &r}, nil
}

// ReviewPreviewMigrationProfile uses the most recent native-selected
// source plan. The caller supplies only a row selector and explicit new
// target mapping. Previous imports are reconciled before checking a new
// mapping, even if the original chosen group or generation is now missing.
func (a *App) ReviewPreviewMigrationProfile(expectedSourceSHA256, expectedPlanSHA256, sourceRow, legacyID string, target MigrationProfileTargetSelection) (MigrationProfileReviewSelection, error) {
	if e := a.ctx.Err(); e != nil {
		return MigrationProfileReviewSelection{}, migrationProfileBoundaryError(e)
	}
	s := a.migration
	s.mu.Lock()
	if s.busy {
		s.mu.Unlock()
		return MigrationProfileReviewSelection{}, errMigrationProfileTicket
	}
	s.profileTicket, s.groupTicket = nil, nil
	if s.source == nil || !time.Now().Before(s.source.expires) || s.source.sourceSHA256 != expectedSourceSHA256 || s.source.planSHA256 != expectedPlanSHA256 {
		s.mu.Unlock()
		return MigrationProfileReviewSelection{}, errMigrationProfileTicket
	}
	source := *s.source
	s.busy = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.busy = false; s.mu.Unlock() }()
	ctx, cancel := context.WithDeadline(a.ctx, source.expires)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	var prior profiledb.ProfileImportResult
	var exists bool
	var mapping MigrationProfileReviewedTarget
	v, e := legacymigration.ReviewProfileCandidateWithCheck(ctx, source.directory, source.sourceSHA256, source.planSHA256, sourceRow, legacyID,
		func(candidate legacymigration.ReviewedProfileCandidate) error {
			store, e := a.migrationOpenedProfileStore()
			if e != nil {
				return e
			}
			prior, exists, e = store.InspectReviewedProfileImport(candidate.SourceKey, candidate.SourceSHA256, candidate.PlanSHA256, candidate.Profile.SourceRow)
			if e != nil || exists {
				return e
			}
			mapping, e = a.migrationProfileTarget(ctx, store, candidate.Profile.FamilyHint, target)
			return e
		})
	if e != nil {
		return MigrationProfileReviewSelection{}, migrationProfileBoundaryError(e)
	}
	if exists {
		r, e := migrationProfileReceipt(prior, v.SourceSHA256, v.PlanSHA256, v.Profile.SourceRow, false)
		if e != nil || !r.PreviouslyImported {
			return MigrationProfileReviewSelection{}, errMigrationProfileUnconfirmed
		}
		return MigrationProfileReviewSelection{Previous: &r}, nil
	}
	r, e := profileReviewProjection(v, mapping)
	if e != nil {
		return MigrationProfileReviewSelection{}, migrationProfileBoundaryError(e)
	}
	r.Ticket = rand.Text()
	expires := time.Now().Add(migrationTicketLifetime)
	if source.expires.Before(expires) {
		expires = source.expires
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.source == nil || *s.source != source || !time.Now().Before(expires) || ctx.Err() != nil {
		return MigrationProfileReviewSelection{}, errMigrationProfileTicket
	}
	s.profileTicket = &migrationProfileTicket{source: source, review: r, sourceKey: v.SourceKey, expires: expires}
	return MigrationProfileReviewSelection{Review: &r}, nil
}

func (a *App) CancelPreviewMigrationProfile(ticket string) {
	s := a.migration
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.profileTicket != nil && s.profileTicket.review.Ticket == ticket {
		s.profileTicket = nil
	}
}

// ApplyPreviewMigrationProfile consumes one reviewed ticket and separately
// explicit consent to a NEW empty profile. All input metadata is from the
// backend's verified previous source/row/target, never renderer JSON data.
func (a *App) ApplyPreviewMigrationProfile(ticket, reviewedSHA256 string, confirmedEmptyMetadataOnly bool) (MigrationProfileApplyResult, error) {
	if !confirmedEmptyMetadataOnly {
		return MigrationProfileApplyResult{}, errMigrationProfileTicket
	}
	s := a.migration
	s.mu.Lock()
	if s.busy || s.profileTicket == nil || s.profileTicket.review.Ticket != ticket {
		s.mu.Unlock()
		return MigrationProfileApplyResult{}, errMigrationProfileTicket
	}
	selected := s.profileTicket
	s.profileTicket = nil
	if !time.Now().Before(selected.expires) || s.source == nil || *s.source != selected.source || selected.review.ReviewSHA256 != reviewedSHA256 {
		s.mu.Unlock()
		return MigrationProfileApplyResult{}, errMigrationProfileTicket
	}
	s.busy = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.busy = false; s.mu.Unlock() }()
	ctx, cancel := context.WithDeadline(a.ctx, selected.expires)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	var store *profiledb.Store
	var prior profiledb.ProfileImportResult
	var exists bool
	var mapping MigrationProfileReviewedTarget
	v, e := legacymigration.ReviewProfileCandidateWithCheck(ctx, selected.source.directory, selected.source.sourceSHA256, selected.source.planSHA256,
		selected.review.SourceRow, selected.review.LegacyID, func(candidate legacymigration.ReviewedProfileCandidate) error {
			if candidate.SourceKey != selected.sourceKey {
				return errMigrationProfileTicket
			}
			var e error
			store, e = a.migrationOpenedProfileStore()
			if e != nil {
				return e
			}
			prior, exists, e = store.InspectReviewedProfileImport(candidate.SourceKey, candidate.SourceSHA256, candidate.PlanSHA256, candidate.Profile.SourceRow)
			if e != nil || exists {
				return e
			}
			mapping, e = a.migrationProfileTarget(ctx, store, candidate.Profile.FamilyHint, migrationProfileChoice(selected.review.Target))
			return e
		})
	if e != nil {
		return MigrationProfileApplyResult{}, migrationProfileBoundaryError(e)
	}
	if exists {
		r, e := migrationProfileReceipt(prior, v.SourceSHA256, v.PlanSHA256, v.Profile.SourceRow, false)
		if e != nil || !r.PreviouslyImported {
			return MigrationProfileApplyResult{}, errMigrationProfileUnconfirmed
		}
		return r, nil
	}
	fresh, e := profileReviewProjection(v, mapping)
	if e != nil || !sameMigrationProfileReview(fresh, selected.review) {
		return MigrationProfileApplyResult{}, errMigrationProfileTicket
	}
	// Hold the task registry only across the short metadata commit (never
	// the full tree hash); no same-ref installation can begin or become
	// unconfirmed between the final check and pin publication.
	ref := kernels.InstallRef{Kernel: kernels.KernelID(mapping.Kernel), SHA256: mapping.SHA256}
	a.tasks.mu.Lock()
	defer a.tasks.mu.Unlock()
	if migrationTargetUnavailableLocked(a.tasks, ref) {
		return MigrationProfileApplyResult{}, errMigrationProfileMapping
	}
	// Store independently validates selected target group revision, global
	// name conflict, historical source key and empty-directory identity
	// under its lock; one atomic metadata/provenance commit. Install
	// generations are immutable to app operations, verified immediately
	// before this create and again before any future launch. This is not a
	// cross-filesystem or malicious same-user tamper-proof transaction.
	r, e := store.ApplyReviewedProfileImportContext(ctx, profiledb.ReviewedProfileImport{
		SourceKey: v.SourceKey, SourceSHA256: v.SourceSHA256, PlanSHA256: v.PlanSHA256, SourceRow: v.Profile.SourceRow,
		ReviewSHA256: fresh.ReviewSHA256, TargetTreeSHA256: mapping.TreeSHA256,
		Draft:               profiledb.ProfileDraft{Name: mapping.Name, GroupID: mapping.GroupID, Family: profiledb.Family(mapping.Family), Version: mapping.Tag, KernelDigest: mapping.SHA256},
		TargetGroupRevision: mapping.GroupRevision,
	})
	if e != nil && !errors.Is(e, profiledb.ErrDurabilityUncertain) {
		return MigrationProfileApplyResult{}, migrationProfileBoundaryError(e)
	}
	return migrationProfileReceipt(r, v.SourceSHA256, v.PlanSHA256, v.Profile.SourceRow, e != nil)
}
