package main

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/workspacecatalog"
)

const workspaceCatalogLeaf = "workspace-catalog"
const workspaceCatalogSource = "workspace-sqlite"
const workspaceMaxRevision uint64 = 1<<53 - 1

var (
	errWorkspaceCatalogUnavailable = errors.New("local workspace catalog unavailable; refresh profile metadata before retrying")
	workspaceProfileID             = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

type ProfileCatalogRow struct {
	ID            string   `json:"id"`
	Tags          []string `json:"tags"`
	TagRevision   uint64   `json:"tagRevision"`
	LastOpenedUTC string   `json:"lastOpenedUTC"`
}
type ProfileCatalogView struct {
	Source string              `json:"source"`
	Rows   []ProfileCatalogRow `json:"rows"`
}
type ProfileCatalogMutation struct {
	Row                 ProfileCatalogRow `json:"row"`
	Conflict            bool              `json:"conflict"`
	DurabilityUncertain bool              `json:"durabilityUncertain"`
}

type workspaceCatalogStore interface {
	Read([]string) (map[string]workspacecatalog.Entry, error)
	SetTagsContext(context.Context, string, uint64, []string) (workspacecatalog.Entry, error)
	RecordObservedStartContext(context.Context, string, time.Time) error
	Close() error
}

type workspaceCatalogState struct {
	mu     sync.Mutex
	root   string // trusted preview parent; never selected by the renderer
	store  workspaceCatalogStore
	closed bool
}

func (a *App) configureWorkspaceCatalog(root string) {
	s := a.workspaceCatalog
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	// Never silently switch roots for an already attached store. Normal
	// creation follows the preview profile store's verified parent.
	if s.root == "" && s.store == nil {
		s.root = root
	}
}

// Keep open/use/close serialized. The SQLite service is lazy and never opens
// the production Electron root, native browser data, or renderer-provided paths.
func (a *App) withWorkspaceCatalog(fn func(workspaceCatalogStore) error) error {
	s := a.workspaceCatalog
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := a.ctx.Err(); e != nil {
		return e
	}
	if s.closed {
		return workspacecatalog.ErrClosed
	}
	if s.store == nil {
		if s.root == "" {
			return errWorkspaceCatalogUnavailable
		}
		root, e := prepareWorkspaceCatalogRoot(s.root)
		if e != nil {
			return e
		}
		store, e := workspacecatalog.Open(root)
		if e != nil {
			return e
		}
		s.store = store
	}
	return fn(s.store)
}
func (a *App) closeWorkspaceCatalog() {
	s := a.workspaceCatalog
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	if s.store != nil {
		_ = s.store.Close()
		s.store = nil
	}
}

func catalogBoundaryError(e error) error {
	return previewBoundaryError(e, errWorkspaceCatalogUnavailable,
		workspacecatalog.ErrInvalid, workspacecatalog.ErrConflict, workspacecatalog.ErrBusy, workspacecatalog.ErrCorrupt, workspacecatalog.ErrClosed, workspacecatalog.ErrCapacity, workspacecatalog.ErrDurability, workspacecatalog.ErrPublicationUnconfirmed,
		profiledb.ErrNotFound, profiledb.ErrProfileArchived, profiledb.ErrCorrupt, profiledb.ErrClosed)
}

func validCatalogIDs(ids []string) bool {
	if ids == nil || len(ids) > 10000 {
		return false
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if !workspaceProfileID.MatchString(id) || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}
func validCatalogTags(tags []string) bool {
	// Explicit JSON [] clears tags; a null/omitted array is never a reset.
	// Storage and App use the same exported Unicode and size validation.
	return tags != nil && workspacecatalog.ValidTags(tags)
}
func catalogTime(v string) (time.Time, bool) {
	t, e := time.Parse(time.RFC3339Nano, v)
	return t, e == nil && !t.IsZero() && t.UTC().Format(time.RFC3339Nano) == v
}
func catalogRow(id string, e workspacecatalog.Entry) (ProfileCatalogRow, error) {
	if !workspaceProfileID.MatchString(id) || e.TagRevision > workspaceMaxRevision || !validCatalogTags(e.Tags) || e.TagRevision == 0 && len(e.Tags) != 0 {
		return ProfileCatalogRow{}, errWorkspaceCatalogUnavailable
	}
	if e.LastOpenedUTC != "" {
		if _, ok := catalogTime(e.LastOpenedUTC); !ok {
			return ProfileCatalogRow{}, errWorkspaceCatalogUnavailable
		}
	}
	tags := append(make([]string, 0, len(e.Tags)), e.Tags...)
	return ProfileCatalogRow{ID: id, Tags: tags, TagRevision: e.TagRevision, LastOpenedUTC: e.LastOpenedUTC}, nil
}
func catalogRows(ids []string, entries map[string]workspacecatalog.Entry) (ProfileCatalogView, error) {
	if !validCatalogIDs(ids) || entries == nil || len(entries) != len(ids) {
		return ProfileCatalogView{}, errWorkspaceCatalogUnavailable
	}
	out := ProfileCatalogView{Source: workspaceCatalogSource, Rows: make([]ProfileCatalogRow, 0, len(ids))}
	for _, id := range ids {
		e, ok := entries[id]
		if !ok {
			return ProfileCatalogView{}, errWorkspaceCatalogUnavailable
		}
		row, err := catalogRow(id, e)
		if err != nil {
			return ProfileCatalogView{}, err
		}
		out.Rows = append(out.Rows, row)
	}
	return out, nil
}
func exactWorkspaceCatalogRow(store workspaceCatalogStore, id string) (ProfileCatalogRow, error) {
	rows, e := store.Read([]string{id})
	if e != nil {
		return ProfileCatalogRow{}, e
	}
	view, e := catalogRows([]string{id}, rows)
	if e != nil {
		return ProfileCatalogRow{}, e
	}
	return view.Rows[0], nil
}

// readWorkspaceCatalog requires an already verified active ID observation
// under the profile operation lock; it does not fetch another profile snapshot.
func (a *App) readWorkspaceCatalog(ids []string) (ProfileCatalogView, error) {
	var value ProfileCatalogView
	e := a.withWorkspaceCatalog(func(store workspaceCatalogStore) error {
		entries, e := store.Read(ids)
		if e != nil {
			return e
		}
		value, e = catalogRows(ids, entries)
		return e
	})
	if e != nil {
		return ProfileCatalogView{}, catalogBoundaryError(e)
	}
	return value, nil
}

// ListPreviewProfileCatalog is the scoped compatibility binding for clients
// without a single-call snapshot. Explicit IDs must all be current active
// profiles; a partial/archived/unknown response never becomes an empty row.
func (a *App) ListPreviewProfileCatalog(ids []string) (ProfileCatalogView, error) {
	if !validCatalogIDs(ids) {
		return ProfileCatalogView{}, workspacecatalog.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return ProfileCatalogView{}, catalogBoundaryError(e)
	}
	if !a.profiles.operations.TryLock() {
		return ProfileCatalogView{}, workspacecatalog.ErrBusy
	}
	defer a.profiles.operations.Unlock()
	if e = a.ctx.Err(); e != nil {
		return ProfileCatalogView{}, catalogBoundaryError(e)
	}
	rows, _, e := s.ListActiveSnapshot()
	if e != nil {
		return ProfileCatalogView{}, catalogBoundaryError(e)
	}
	active := make(map[string]bool, len(rows))
	for _, p := range rows {
		if p.Archived {
			return ProfileCatalogView{}, profiledb.ErrCorrupt
		}
		active[p.ID] = true
	}
	for _, id := range ids {
		if !active[id] {
			return ProfileCatalogView{}, profiledb.ErrNotFound
		}
	}
	return a.readWorkspaceCatalog(ids)
}

// SetPreviewProfileTags is the only renderer-facing catalog mutation. Its
// revision belongs to tags alone; history updates and other profile metadata
// never increment it. No profile/browser data, executable, URL or credentials
// fields are accepted. A conflict is returned as an authoritative readback, not a
// successful write. An unconfirmed write is never silently repeated.
func (a *App) SetPreviewProfileTags(id string, expectedRevision uint64, tags []string) (ProfileCatalogMutation, error) {
	if !workspaceProfileID.MatchString(id) || expectedRevision > workspaceMaxRevision || !validCatalogTags(tags) {
		return ProfileCatalogMutation{}, workspacecatalog.ErrInvalid
	}
	s, e := a.profileStore()
	if e != nil {
		return ProfileCatalogMutation{}, catalogBoundaryError(e)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if e = a.ctx.Err(); e != nil {
		return ProfileCatalogMutation{}, catalogBoundaryError(e)
	}
	profile, e := s.GetProfile(id)
	if e != nil {
		return ProfileCatalogMutation{}, catalogBoundaryError(e)
	}
	if profile.ID != id {
		return ProfileCatalogMutation{}, profiledb.ErrCorrupt
	}
	if profile.Archived {
		return ProfileCatalogMutation{}, profiledb.ErrProfileArchived
	}
	var value ProfileCatalogMutation
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
	defer cancel()
	e = a.withWorkspaceCatalog(func(store workspaceCatalogStore) error {
		// Read the exact current revision and value before performing CAS.
		// This lets us verify the increment/no-op contract and return a
		// concrete conflict without ever applying the stale draft.
		before, err := exactWorkspaceCatalogRow(store, id)
		if err != nil {
			return err
		}
		if before.TagRevision != expectedRevision {
			value = ProfileCatalogMutation{Row: before, Conflict: true}
			return nil
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		saved, err := store.SetTagsContext(ctx, id, expectedRevision, tags)
		if errors.Is(err, workspacecatalog.ErrPublicationUnconfirmed) {
			return err
		}
		if errors.Is(err, workspacecatalog.ErrConflict) {
			now, readErr := exactWorkspaceCatalogRow(store, id)
			if readErr != nil {
				return readErr
			}
			if now.TagRevision == expectedRevision {
				return workspacecatalog.ErrPublicationUnconfirmed
			}
			value = ProfileCatalogMutation{Row: now, Conflict: true}
			return nil
		}
		uncertain := errors.Is(err, workspacecatalog.ErrDurability)
		if err != nil && !uncertain {
			return err
		}
		row, rowErr := catalogRow(id, saved)
		if rowErr != nil {
			return workspacecatalog.ErrPublicationUnconfirmed
		}
		wantRev := expectedRevision
		if !slices.Equal(before.Tags, tags) {
			if wantRev == workspaceMaxRevision {
				return workspacecatalog.ErrPublicationUnconfirmed
			}
			wantRev++
		}
		if row.TagRevision != wantRev || !slices.Equal(row.Tags, tags) || row.LastOpenedUTC != before.LastOpenedUTC {
			return workspacecatalog.ErrPublicationUnconfirmed
		}
		now, readErr := exactWorkspaceCatalogRow(store, id)
		if readErr != nil {
			return workspacecatalog.ErrPublicationUnconfirmed
		}
		if row.TagRevision != now.TagRevision || !slices.Equal(row.Tags, now.Tags) || row.LastOpenedUTC != now.LastOpenedUTC {
			return workspacecatalog.ErrPublicationUnconfirmed
		}
		value = ProfileCatalogMutation{Row: now, DurabilityUncertain: uncertain}
		return nil
	})
	if e != nil {
		return ProfileCatalogMutation{}, catalogBoundaryError(e)
	}
	return value, nil
}

// Called only for the App's just-admitted (not renderer-supplied) owned
// process receipt, with the same profile operation lock as Start. Do not
// write history from a mere poll, stale PID, failed launch, or archived row.
func (a *App) recordWorkspaceStart(profile profiledb.Profile, state processes.Status) error {
	if profile.Archived || !workspaceProfileID.MatchString(profile.ID) || state.ProfileID != profile.ID || state.Family != processes.Family(profile.Family) || state.State != processes.Running || state.PID <= 0 || state.StartedAt.IsZero() || !state.EndedAt.IsZero() || state.CleanupUnconfirmed || state.StartedAt.After(time.Now().Add(5*time.Second)) {
		return errWorkspaceCatalogUnavailable
	}
	started := state.StartedAt.UTC()
	if _, ok := catalogTime(started.Format(time.RFC3339Nano)); !ok {
		return errWorkspaceCatalogUnavailable
	}
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
	defer cancel()
	return a.withWorkspaceCatalog(func(store workspaceCatalogStore) error {
		if e := ctx.Err(); e != nil {
			return e
		}
		if e := store.RecordObservedStartContext(ctx, profile.ID, started); e != nil {
			return e
		}
		now, e := exactWorkspaceCatalogRow(store, profile.ID)
		if e != nil {
			return e
		}
		observed, ok := catalogTime(now.LastOpenedUTC)
		if !ok || observed.Before(started) {
			return workspacecatalog.ErrPublicationUnconfirmed
		}
		return nil
	})
}
