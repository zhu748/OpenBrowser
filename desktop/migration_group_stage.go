package main

import (
	"context"
	"crypto/rand"
	"errors"
	"slices"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

const (
	migrationPlanLifetime   = 10 * time.Minute
	migrationTicketLifetime = 5 * time.Minute
)

var errMigrationGroupTicket = errors.New("reviewed group selection expired or changed; perform native review again")

type migrationPlanSource struct {
	directory    string
	sourceSHA256 string
	planSHA256   string
	expires      time.Time
}

type migrationGroupTicket struct {
	source         migrationPlanSource
	stageDirectory string
	review         MigrationGroupStageReview
	expires        time.Time
}

type MigrationGroupStageReviewedRow struct {
	ID        string `json:"id"`
	SourceRow string `json:"sourceRow"`
	LegacyID  string `json:"legacyId"`
	Name      string `json:"name"`
}

type MigrationGroupStageReview struct {
	Ticket         string                           `json:"ticket"`
	SourceSHA256   string                           `json:"sourceSHA256"`
	PlanSHA256     string                           `json:"planSHA256"`
	ManifestSHA256 string                           `json:"manifestSHA256"`
	GroupCount     int                              `json:"groupCount"`
	Groups         []MigrationGroupStageReviewedRow `json:"groups"`
}

type MigrationGroupStageSelection struct {
	Cancelled bool                       `json:"cancelled"`
	Review    *MigrationGroupStageReview `json:"review,omitempty"`
}

type MigrationGroupStageApplyResult struct {
	SourceSHA256        string                           `json:"sourceSHA256"`
	PlanSHA256          string                           `json:"planSHA256"`
	ManifestSHA256      string                           `json:"manifestSHA256"`
	GroupCount          int                              `json:"groupCount"`
	Created             int                              `json:"created"`
	PreviouslyApplied   bool                             `json:"previouslyApplied"`
	DurabilityUncertain bool                             `json:"durabilityUncertain"`
	Groups              []profiledb.GroupImportRowResult `json:"groups"`
}

func migrationGroupBoundaryError(e error) error {
	return previewBoundaryError(e, errPreviewMigrationUnavailable,
		errMigrationGroupTicket,
		legacymigration.ErrSnapshotRequired, legacymigration.ErrPlanCapacity, legacymigration.ErrSourceChanged,
		legacymigration.ErrDestination, legacymigration.ErrIntegrity, legacymigration.ErrSchema,
		legacymigration.ErrSnapshotDigestMismatch, legacymigration.ErrGroupStageApproval,
		legacymigration.ErrGroupStageConflict, legacymigration.ErrGroupStageSelection,
		profiledb.ErrGroupImportConflict, profiledb.ErrGroupImportUnprovenExisting,
		profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain,
		profiledb.ErrInvalid, profiledb.ErrClosed, profiledb.ErrBusy, profiledb.ErrCorrupt, profiledb.ErrCapacity)
}

func (a *App) setMigrationGroupStagePicker(p migrationPicker) {
	s := a.migration
	s.mu.Lock()
	s.stagePick = p
	s.groupTicket = nil
	s.mu.Unlock()
}

func migrationGroupReview(v legacymigration.ReviewedGroupStage) MigrationGroupStageReview {
	r := MigrationGroupStageReview{SourceSHA256: v.SourceSHA256, PlanSHA256: v.PlanSHA256,
		ManifestSHA256: v.ManifestSHA256, GroupCount: len(v.Groups), Groups: make([]MigrationGroupStageReviewedRow, 0, len(v.Groups))}
	for _, g := range v.Groups {
		r.Groups = append(r.Groups, MigrationGroupStageReviewedRow{g.TargetID, g.SourceRow, g.LegacyID, g.Name})
	}
	return r
}

func sameGroupStageReview(a, b MigrationGroupStageReview) bool {
	return a.SourceSHA256 == b.SourceSHA256 && a.PlanSHA256 == b.PlanSHA256 &&
		a.ManifestSHA256 == b.ManifestSHA256 && a.GroupCount == b.GroupCount && slices.Equal(a.Groups, b.Groups)
}

// SelectPreviewMigrationGroupStage uses the previous successful native
// snapshot selection, never a renderer-supplied path or record. A fresh
// trusted native directory dialog selects the stage and the exact source
// plan is recomputed before showing the short-lived reviewed selection.
func (a *App) SelectPreviewMigrationGroupStage(expectedSourceSHA256, expectedPlanSHA256 string) (MigrationGroupStageSelection, error) {
	if e := a.ctx.Err(); e != nil {
		return MigrationGroupStageSelection{}, migrationGroupBoundaryError(e)
	}
	s := a.migration
	s.mu.Lock()
	if s.busy {
		s.mu.Unlock()
		return MigrationGroupStageSelection{}, errMigrationGroupTicket
	}
	s.groupTicket, s.profileTicket = nil, nil // a new native selection supersedes any old ticket
	if s.stagePick == nil || s.source == nil || !time.Now().Before(s.source.expires) ||
		s.source.sourceSHA256 != expectedSourceSHA256 || s.source.planSHA256 != expectedPlanSHA256 {
		s.mu.Unlock()
		return MigrationGroupStageSelection{}, errMigrationGroupTicket
	}
	source := *s.source
	pick := s.stagePick
	s.busy = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.busy = false; s.mu.Unlock() }()
	stage, e := pick()
	if e != nil {
		return MigrationGroupStageSelection{}, migrationGroupBoundaryError(e)
	}
	if stage == "" {
		return MigrationGroupStageSelection{Cancelled: true}, nil
	}
	ctx, cancel := context.WithDeadline(a.ctx, source.expires)
	defer cancel()
	verified, e := legacymigration.ReviewGroupStage(ctx, source.directory, stage, source.sourceSHA256, source.planSHA256, "")
	if e != nil {
		return MigrationGroupStageSelection{}, migrationGroupBoundaryError(e)
	}
	r := migrationGroupReview(verified)
	r.Ticket = rand.Text()
	now := time.Now()
	expires := now.Add(migrationTicketLifetime)
	if source.expires.Before(expires) {
		expires = source.expires
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.source == nil || *s.source != source || !now.Before(expires) || ctx.Err() != nil {
		return MigrationGroupStageSelection{}, errMigrationGroupTicket
	}
	ticketReview := r
	ticketReview.Groups = slices.Clone(r.Groups)
	s.groupTicket = &migrationGroupTicket{source: source, stageDirectory: stage, review: ticketReview, expires: expires}
	return MigrationGroupStageSelection{Review: &r}, nil
}

// CancelPreviewMigrationGroupStage can only revoke the exact unconsumed
// ticket. It never affects an in-flight application or a newer review.
func (a *App) CancelPreviewMigrationGroupStage(ticket string) {
	s := a.migration
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.groupTicket != nil && s.groupTicket.review.Ticket == ticket {
		s.groupTicket = nil
	}
}

// ApplyPreviewMigrationGroupStage requires a deliberate second confirmation
// of exactly the reviewed manifest. It consumes a ticket once, revalidates
// both native-selected artifacts, compares all reviewed immutable group
// rows, then invokes one atomic group-only transaction. No path/name/ID
// or raw manifest is accepted from the renderer.
func (a *App) ApplyPreviewMigrationGroupStage(ticket, reviewedManifestSHA256 string, confirmedGroupNamesOnly bool) (MigrationGroupStageApplyResult, error) {
	if !confirmedGroupNamesOnly {
		return MigrationGroupStageApplyResult{}, errMigrationGroupTicket
	}
	s := a.migration
	s.mu.Lock()
	if s.busy || s.groupTicket == nil || s.groupTicket.review.Ticket != ticket {
		s.mu.Unlock()
		return MigrationGroupStageApplyResult{}, errMigrationGroupTicket
	}
	selected := s.groupTicket
	s.groupTicket = nil
	if !time.Now().Before(selected.expires) || s.source == nil || *s.source != selected.source ||
		selected.review.ManifestSHA256 != reviewedManifestSHA256 {
		s.mu.Unlock()
		return MigrationGroupStageApplyResult{}, errMigrationGroupTicket
	}
	s.busy = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.busy = false; s.mu.Unlock() }()
	ctx, cancel := context.WithDeadline(a.ctx, selected.expires)
	defer cancel()
	// Serialize other profile metadata operations before rechecking the
	// approved artifacts, so an unrelated long mutation cannot insert a
	// waiting interval between verification and use of the reviewed data.
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	fresh, e := legacymigration.ReviewGroupStage(ctx, selected.source.directory, selected.stageDirectory,
		selected.source.sourceSHA256, selected.source.planSHA256, selected.review.ManifestSHA256)
	if e != nil {
		return MigrationGroupStageApplyResult{}, migrationGroupBoundaryError(e)
	}
	if !sameGroupStageReview(migrationGroupReview(fresh), selected.review) {
		return MigrationGroupStageApplyResult{}, errMigrationGroupTicket
	}
	store, e := a.profileStore()
	if e != nil {
		return MigrationGroupStageApplyResult{}, migrationGroupBoundaryError(e)
	}
	if e = ctx.Err(); e != nil {
		return MigrationGroupStageApplyResult{}, migrationGroupBoundaryError(e)
	}
	batch := profiledb.ReviewedGroupBatch{SourceSHA256: fresh.SourceSHA256, PlanSHA256: fresh.PlanSHA256,
		ManifestSHA256: fresh.ManifestSHA256, Groups: make([]profiledb.GroupImportDraft, 0, len(fresh.Groups))}
	for _, g := range fresh.Groups {
		batch.Groups = append(batch.Groups, profiledb.GroupImportDraft{ID: g.TargetID, Name: g.Name})
	}
	r, e := store.ApplyReviewedGroupBatchContext(ctx, batch)
	if e != nil && !errors.Is(e, profiledb.ErrDurabilityUncertain) {
		return MigrationGroupStageApplyResult{}, migrationGroupBoundaryError(e)
	}
	// The backend confirmed the exact publication/readback. A known visible
	// operation with a directory flush warning can be shown as such; raw
	// errors or unconfirmed publication must never return a success receipt.
	return MigrationGroupStageApplyResult{SourceSHA256: r.SourceSHA256, PlanSHA256: r.PlanSHA256, ManifestSHA256: r.ManifestSHA256,
		GroupCount: r.GroupCount, Created: r.Created, PreviouslyApplied: r.PreviouslyApplied, DurabilityUncertain: e != nil, Groups: r.Groups}, nil
}
