package main

import "github.com/zhu748/OpenBrowser/desktop/internal/profiledb"

// PreviewProfileSnapshot is one observed active catalog, not a process,
// recovery, kernel-verification, filesystem-path or archive-list receipt.
// Consistency describes the profile and group lists only: both were copied
// from a single verified metadata snapshot, not separate list calls.
type PreviewProfileSnapshot struct {
	Profiles    []ProfileView       `json:"profiles"`
	Groups      []profiledb.Group   `json:"groups"`
	Consistency string              `json:"consistency"`
	Catalog     *ProfileCatalogView `json:"catalog,omitempty"`
}

// GetPreviewProfileSnapshot is the optional single-call replacement for the
// two independent desktop metadata reads. Existing ListProfiles, ListGroups
// and ListArchivedPreviewProfiles remain available to older clients. Profile
// metadata never waits on the operation lock; the optional separate catalog
// attaches only if the lock is immediately available. No browser services or
// recovery data are initialized or read by this observation.
func (a *App) GetPreviewProfileSnapshot() (PreviewProfileSnapshot, error) {
	s, e := a.profileStore()
	if e != nil {
		return PreviewProfileSnapshot{}, profileMetadataBoundaryError(e)
	}
	// Never wait on a long-running launch, install, backup or migration merely
	// to show the profile/group list. Catalog metadata is optional and is only
	// attached while the same business lock protects current active IDs.
	catalogEligible := a.profiles.operations.TryLock()
	if catalogEligible {
		defer a.profiles.operations.Unlock()
	}
	profiles, groups, e := s.ListActiveSnapshot()
	if e != nil {
		return PreviewProfileSnapshot{}, profileMetadataBoundaryError(e)
	}
	if profiles == nil || groups == nil {
		return PreviewProfileSnapshot{}, profiledb.ErrCorrupt
	}
	out := make([]ProfileView, 0, len(profiles))
	for _, p := range profiles {
		// The backend reader excludes archived profiles. Do not expose a
		// partial active view if this invariant is ever broken.
		if p.Archived {
			return PreviewProfileSnapshot{}, profiledb.ErrCorrupt
		}
		out = append(out, profileView(p))
	}
	if e = a.ctx.Err(); e != nil {
		return PreviewProfileSnapshot{}, profileMetadataBoundaryError(e)
	}
	result := PreviewProfileSnapshot{Profiles: out, Groups: groups, Consistency: "atomic"}
	if catalogEligible {
		ids := make([]string, 0, len(profiles))
		for _, p := range profiles {
			ids = append(ids, p.ID)
		}
		if observed, err := a.readWorkspaceCatalog(ids); err == nil {
			result.Catalog = &observed
		}
		// Missing means unconfirmed; do not invent empty tags/history or
		// downgrade the already verified profile/group snapshot.
	}
	if e = a.ctx.Err(); e != nil {
		return PreviewProfileSnapshot{}, profileMetadataBoundaryError(e)
	}
	return result, nil
}
