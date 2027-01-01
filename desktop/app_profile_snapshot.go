package main

import "github.com/zhu748/OpenBrowser/desktop/internal/profiledb"

// PreviewProfileSnapshot is one observed active catalog, not a process,
// recovery, kernel-verification, filesystem-path or archive-list receipt.
// Consistency describes the profile and group lists only: both were copied
// from a single verified metadata snapshot, not separate list calls.
type PreviewProfileSnapshot struct {
	Profiles    []ProfileView     `json:"profiles"`
	Groups      []profiledb.Group `json:"groups"`
	Consistency string            `json:"consistency"`
}

// GetPreviewProfileSnapshot is the optional single-call replacement for the
// two independent desktop metadata reads. Existing ListProfiles, ListGroups
// and ListArchivedPreviewProfiles remain available to older clients. This
// does not acquire the longer-running profile operation lock, initialize
// browser services, read recovery markers, or create/change any records.
func (a *App) GetPreviewProfileSnapshot() (PreviewProfileSnapshot, error) {
	s, e := a.profileStore()
	if e != nil {
		return PreviewProfileSnapshot{}, profileMetadataBoundaryError(e)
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
	return PreviewProfileSnapshot{Profiles: out, Groups: groups, Consistency: "atomic"}, nil
}
