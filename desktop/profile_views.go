package main

import (
	"path/filepath"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

type profileState struct {
	mu         sync.Mutex
	operations sync.Mutex
	store      *profiledb.Store
}

type ProfileView struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	GroupID      string `json:"groupId"`
	Family       string `json:"family"`
	Version      string `json:"version"`
	KernelDigest string `json:"kernelDigest"`
	Revision     uint64 `json:"revision"`
	Favorite     bool   `json:"favorite"`
	Remark       string `json:"remark"`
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
	return p.store, err
}
func profileView(v profiledb.Profile) ProfileView {
	return ProfileView{ID: v.ID, Name: v.Name, GroupID: v.GroupID, Family: string(v.Family), Version: v.Version, KernelDigest: v.KernelDigest, Revision: v.Revision, Favorite: v.Favorite, Remark: v.Remark}
}
func (a *App) ListProfiles() ([]ProfileView, error) {
	s, err := a.profileStore()
	if err != nil {
		return nil, err
	}
	ps, err := s.ListProfiles()
	if err != nil {
		return nil, err
	}
	out := make([]ProfileView, 0, len(ps))
	for _, p := range ps {
		out = append(out, profileView(p))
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
