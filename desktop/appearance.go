package main

import (
	"errors"
	"path/filepath"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/settings"
)

type settingsState struct {
	mu    sync.Mutex
	store *settings.Store
}
type SettingsMutation struct {
	Preferences         settings.Preferences `json:"preferences"`
	Conflict            bool                 `json:"conflict"`
	DurabilityUncertain bool                 `json:"durabilityUncertain"`
}

func (a *App) appearanceStore() (*settings.Store, error) {
	s := a.settings
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, err
	}
	if s.store != nil {
		return s.store, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, err
	}
	s.store, err = settings.Open(filepath.Join(root, "settings"))
	return s.store, err
}
func (a *App) GetPreviewSettings() (settings.Preferences, error) {
	s, err := a.appearanceStore()
	if err != nil {
		return settings.Preferences{}, err
	}
	return s.Get()
}
func (a *App) UpdatePreviewSettings(revision uint64, theme, locale string) (SettingsMutation, error) {
	s, err := a.appearanceStore()
	if err != nil {
		return SettingsMutation{}, err
	}
	if err = a.ctx.Err(); err != nil {
		return SettingsMutation{}, err
	}
	p, err := s.Update(revision, theme, locale)
	switch {
	case err == nil:
		return SettingsMutation{Preferences: p}, nil
	case errors.Is(err, settings.ErrConflict):
		return SettingsMutation{Preferences: p, Conflict: true}, nil
	case errors.Is(err, settings.ErrDurability):
		return SettingsMutation{Preferences: p, DurabilityUncertain: true}, nil
	default:
		return SettingsMutation{}, err
	}
}
func (a *App) closeSettings() {
	p := a.settings
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.store != nil {
		_ = p.store.Close()
		p.store = nil
	}
}
