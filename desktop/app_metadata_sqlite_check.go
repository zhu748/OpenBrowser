package main

import (
	"context"
	"errors"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// PreviewMetadataSQLiteCheck is an anonymous point-in-time compatibility
// report, not a migration, backup, or activation receipt.
type PreviewMetadataSQLiteCheck struct {
	Status       string                          `json:"status"`
	SourceSchema int                             `json:"sourceSchema,omitempty"`
	TargetSchema int                             `json:"targetSchema,omitempty"`
	Counts       *profiledb.MetadataSQLiteCounts `json:"counts,omitempty"`
}

// CheckPreviewMetadataSQLite never initializes any service, accepts a path,
// changes metadata or writes a SQLite image to disk.
func (a *App) CheckPreviewMetadataSQLite() PreviewMetadataSQLiteCheck {
	return a.checkPreviewMetadataSQLite(nil)
}
func (a *App) checkPreviewMetadataSQLite(afterCapture func()) PreviewMetadataSQLiteCheck {
	unavailable := PreviewMetadataSQLiteCheck{Status: "unavailable"}
	busy := PreviewMetadataSQLiteCheck{Status: "busy"}
	changed := PreviewMetadataSQLiteCheck{Status: "changed"}
	p := a.profiles
	if p == nil || a.ctx == nil {
		return unavailable
	}
	if !p.sqliteCheck.TryLock() {
		return busy
	}
	defer p.sqliteCheck.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	if !p.operations.TryLock() {
		return busy
	}
	if !p.mu.TryLock() {
		p.operations.Unlock()
		return busy
	}
	s := p.store
	if ctx.Err() != nil || s == nil {
		p.mu.Unlock()
		p.operations.Unlock()
		return unavailable
	}
	frozen, e := s.CaptureMetadataSQLiteCheck(ctx)
	p.mu.Unlock()
	p.operations.Unlock()
	if errors.Is(e, profiledb.ErrBusy) {
		return busy
	}
	if errors.Is(e, profiledb.ErrMetadataSQLiteChanged) {
		return changed
	}
	if e != nil {
		return unavailable
	}
	defer frozen.Close()
	if afterCapture != nil {
		afterCapture()
	} // trusted test hook, never a binding
	counts, e := frozen.Convert(ctx)
	if errors.Is(e, profiledb.ErrBusy) {
		return busy
	}
	if e != nil {
		return unavailable
	}
	if !p.operations.TryLock() {
		return busy
	}
	defer p.operations.Unlock()
	if !p.mu.TryLock() {
		return busy
	}
	defer p.mu.Unlock()
	if p.store != s {
		return changed
	}
	if e = frozen.Confirm(ctx); errors.Is(e, profiledb.ErrBusy) {
		return busy
	} else if errors.Is(e, profiledb.ErrMetadataSQLiteChanged) {
		return changed
	} else if e != nil {
		return unavailable
	}
	return PreviewMetadataSQLiteCheck{Status: "verified", SourceSchema: 2, TargetSchema: 1, Counts: &counts}
}
