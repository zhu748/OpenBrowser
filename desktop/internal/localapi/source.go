package localapi

import (
	"context"
	"errors"
	"regexp"
	"strings"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// Source must return a stable-order window of at most count entries (at most
// 101) and honor cancellation. Errors are never passed through to clients.
// Lists are independent snapshots; requests do not create, start or open anything.
type Source interface {
	Profiles(ctx context.Context, offset, count int) ([]Profile, error)
	Groups(ctx context.Context, offset, count int) ([]Group, error)
	Processes(ctx context.Context, offset, count int) ([]Process, error)
}

type Profile struct {
	ID       string `json:"id"`
	GroupID  string `json:"groupId,omitempty"`
	Family   string `json:"family"`
	Version  string `json:"version"`
	Revision uint64 `json:"revision"`
}
type Group struct {
	ID       string `json:"id"`
	Revision uint64 `json:"revision"`
}
type Process struct {
	ProfileID          string `json:"profileId"`
	State              string `json:"state"`
	CleanupUnconfirmed bool   `json:"cleanupUnconfirmed"`
}

var (
	idRE         = regexp.MustCompile(`^[0-9a-f]{32}$`)
	versionRE    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$`)
	versionDigit = regexp.MustCompile(`[0-9]`)
	errSource    = errors.New("metadata unavailable")
)

func validID(id string) bool        { return len(id) == 32 && idRE.MatchString(id) }
func validRevision(rev uint64) bool { return rev > 0 && rev <= 1<<53-1 }
func (p Profile) valid() bool {
	return validID(p.ID) && (p.GroupID == "" || validID(p.GroupID)) &&
		(p.Family == "chromium" || p.Family == "firefox") && validRevision(p.Revision) &&
		len(p.Version) <= 120 && versionRE.MatchString(p.Version) && versionDigit.MatchString(p.Version) && !strings.Contains(p.Version, "..")
}
func (g Group) valid() bool { return validID(g.ID) && validRevision(g.Revision) }
func (p Process) valid() bool {
	return validID(p.ProfileID) && (p.State == "running" || p.State == "stopping" || p.State == "exited" || p.State == "failed")
}

// Catalog is the read-only subset implemented by an already-open profiledb.Store.
type Catalog interface {
	ListProfiles() ([]profiledb.Profile, error)
	ListGroups() ([]profiledb.Group, error)
}
type storeSource struct {
	catalog Catalog
	observe func() []processes.Status
}

// FromStores adapts an already-open catalog and optional observation callback
// (e.g. supervisor.List). It never creates a store or initializes a supervisor.
// A nil observer means there are no observations, not that profiles are stopped.
func FromStores(c Catalog, observe func() []processes.Status) (Source, error) {
	if c == nil {
		return nil, errSource
	}
	return storeSource{c, observe}, nil
}

func project[A, B any](ctx context.Context, offset, count int, read func() ([]A, error), convert func(A) B) ([]B, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if offset < 0 || count < 1 || count > maxLimit+1 {
		return nil, errSource
	}
	all, err := read()
	if err != nil {
		if e := ctx.Err(); e != nil {
			return nil, e
		}
		return nil, errSource
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	start := min(offset, len(all))
	window := all[start : start+min(count, len(all)-start)]
	out := make([]B, 0, len(window))
	for _, row := range window {
		out = append(out, convert(row))
	}
	return out, nil
}

func (s storeSource) Profiles(ctx context.Context, offset, count int) ([]Profile, error) {
	return project(ctx, offset, count, func() ([]profiledb.Profile, error) {
		all, e := s.catalog.ListProfiles()
		if e != nil {
			return nil, e
		}
		active := make([]profiledb.Profile, 0, len(all))
		for _, p := range all {
			if e = ctx.Err(); e != nil {
				return nil, e
			}
			if !p.Archived {
				active = append(active, p)
			}
		}
		return active, nil
	}, func(p profiledb.Profile) Profile {
		return Profile{ID: p.ID, GroupID: p.GroupID, Family: string(p.Family), Version: p.Version, Revision: p.Revision}
	})
}
func (s storeSource) Groups(ctx context.Context, offset, count int) ([]Group, error) {
	return project(ctx, offset, count, s.catalog.ListGroups, func(g profiledb.Group) Group { return Group{ID: g.ID, Revision: g.Revision} })
}
func (s storeSource) Processes(ctx context.Context, offset, count int) ([]Process, error) {
	return project(ctx, offset, count, func() ([]processes.Status, error) {
		if s.observe == nil {
			return nil, nil
		}
		// Retained historical process rows must not disclose archived IDs.
		// Filter the full observation snapshot before applying pagination;
		// if catalog visibility is unknown, fail closed rather than guessing.
		all, e := s.catalog.ListProfiles()
		if e != nil {
			return nil, e
		}
		archived := make(map[string]bool)
		for _, p := range all {
			if e = ctx.Err(); e != nil {
				return nil, e
			}
			if p.Archived {
				archived[p.ID] = true
			}
		}
		observed := s.observe()
		visible := make([]processes.Status, 0, len(observed))
		for _, p := range observed {
			if e = ctx.Err(); e != nil {
				return nil, e
			}
			if !archived[p.ProfileID] {
				visible = append(visible, p)
			}
		}
		return visible, nil
	}, func(p processes.Status) Process {
		return Process{ProfileID: p.ProfileID, State: string(p.State), CleanupUnconfirmed: p.CleanupUnconfirmed}
	})
}
