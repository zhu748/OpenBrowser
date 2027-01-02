package main

import (
	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"path/filepath"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

type profileState struct {
	mu          sync.Mutex
	operations  sync.Mutex
	sqliteCheck sync.Mutex
	store       *profiledb.Store
}

type ProfileView struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	GroupID       string `json:"groupId"`
	Family        string `json:"family"`
	Version       string `json:"version"`
	KernelDigest  string `json:"kernelDigest"`
	Revision      uint64 `json:"revision"`
	PreviewNumber uint64 `json:"previewNumber,omitempty"`
	Favorite      bool   `json:"favorite"`
	Remark        string `json:"remark"`
	Archived      bool   `json:"archived"`
	OpenBlankPage bool   `json:"openBlankPage"`
	// Fingerprint is the stored identity; nil means kernel-native defaults.
	Fingerprint *kernelcfg.Config `json:"fingerprint,omitempty"`
	ProxyID     string            `json:"proxyId,omitempty"`
	// ExtensionIDs lists assigned extension packages (Chromium only) as a
	// JSON array; absent when none are assigned.
	ExtensionIDs *profiledb.ExtensionSet `json:"extensionIds,omitempty"`
}

func (a *App) profileStore() (*profiledb.Store, error) {
	p := a.profiles
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, err
	}
	if p.store != nil {
		return p.store, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, err
	}
	p.store, err = profiledb.Open(filepath.Join(root, "profiles"))
	if err == nil {
		a.configureWorkspaceCatalog(root)
	}
	return p.store, err
}
func profileView(v profiledb.Profile) ProfileView {
	return ProfileView{ID: v.ID, Name: v.Name, GroupID: v.GroupID, Family: string(v.Family), Version: v.Version, KernelDigest: v.KernelDigest, Revision: v.Revision, PreviewNumber: v.PreviewNumber, Favorite: v.Favorite, Remark: v.Remark, Archived: v.Archived, OpenBlankPage: bool(v.OpenBlankPage), Fingerprint: kernelcfg.CloneConfig(v.Fingerprint), ProxyID: v.ProxyID, ExtensionIDs: v.ExtensionIDs.Clone()}
}
func (a *App) ListProfiles() ([]ProfileView, error) {
	return a.listProfilesByArchive(false)
}
func (a *App) ListArchivedPreviewProfiles() ([]ProfileView, error) {
	return a.listProfilesByArchive(true)
}
func (a *App) listProfilesByArchive(archived bool) ([]ProfileView, error) {
	s, err := a.profileStore()
	if err != nil {
		return nil, profileMetadataBoundaryError(err)
	}
	ps, err := s.ListProfiles()
	if err != nil {
		return nil, profileMetadataBoundaryError(err)
	}
	out := make([]ProfileView, 0, len(ps))
	for _, p := range ps {
		if p.Archived == archived {
			out = append(out, profileView(p))
		}
	}
	return out, nil
}
func (a *App) ListGroups() ([]profiledb.Group, error) {
	s, err := a.profileStore()
	if err != nil {
		return nil, err
	}
	return s.ListGroups()
}
func (a *App) closeProfiles() {
	p := a.profiles
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.store != nil {
		_ = p.store.Close()
		p.store = nil
	}
}

func extensionIDsOf(v profiledb.Profile) []string {
	if v.ExtensionIDs == nil {
		return nil
	}
	return append([]string{}, v.ExtensionIDs.IDs...)
}
