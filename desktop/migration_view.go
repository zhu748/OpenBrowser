package main

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
)

type migrationPicker func() (string, error)
type migrationState struct {
	mu            sync.Mutex
	pick          migrationPicker
	stagePick     migrationPicker
	busy          bool
	source        *migrationPlanSource
	groupTicket   *migrationGroupTicket
	profileTicket *migrationProfileTicket
}
type MigrationSelection struct {
	Cancelled bool                           `json:"cancelled"`
	Plan      *legacymigration.MigrationPlan `json:"plan,omitempty"`
}

func (a *App) setMigrationPicker(p migrationPicker) {
	s := a.migration
	s.mu.Lock()
	s.pick = p
	s.source, s.groupTicket, s.profileTicket = nil, nil, nil
	s.mu.Unlock()
}

// SelectPreviewMigrationPlan requires the owner's explicit statement that the
// chosen input is the separate verified offline snapshot. A trusted native
// chooser supplies the directory, never the renderer. No source or preview
// target writes, no automatic import or application are performed.
func (a *App) SelectPreviewMigrationPlan(confirmedSnapshot bool) (MigrationSelection, error) {
	if !confirmedSnapshot {
		return MigrationSelection{}, legacymigration.ErrSnapshotRequired
	}
	if e := a.ctx.Err(); e != nil {
		return MigrationSelection{}, migrationBoundaryError(e)
	}
	s := a.migration
	s.mu.Lock()
	if s.busy || s.pick == nil {
		s.mu.Unlock()
		return MigrationSelection{}, errors.New("native snapshot selection unavailable or busy")
	}
	pick := s.pick
	s.source, s.groupTicket, s.profileTicket = nil, nil, nil
	s.busy = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.busy = false; s.mu.Unlock() }()
	dir, e := pick()
	if e != nil {
		return MigrationSelection{}, migrationBoundaryError(e)
	}
	if dir == "" {
		return MigrationSelection{Cancelled: true}, nil
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	plan, e := legacymigration.PlanFromSnapshot(ctx, dir, true)
	if e != nil {
		return MigrationSelection{}, migrationBoundaryError(e)
	}
	if plan.ApplyAllowed || !plan.VerifyDigest() {
		return MigrationSelection{}, errors.New("invalid read-only migration plan")
	}
	if e := ctx.Err(); e != nil {
		return MigrationSelection{}, migrationBoundaryError(e)
	}
	s.mu.Lock()
	s.source = &migrationPlanSource{directory: dir, sourceSHA256: plan.SourceSHA256, planSHA256: plan.PlanSHA256, expires: time.Now().Add(migrationPlanLifetime)}
	s.mu.Unlock()
	return MigrationSelection{Plan: &plan}, nil
}
