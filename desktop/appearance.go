package main

import (
	"errors"
	"os"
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

var errPreviewSettingsUnavailable = errors.New("preview appearance settings unavailable")

func appearanceBoundaryError(err error) error {
	return previewBoundaryError(err, errPreviewSettingsUnavailable,
		settings.ErrPublicationUnconfirmed, settings.ErrDurability, settings.ErrConflict,
		settings.ErrInvalid, settings.ErrCorrupt, settings.ErrBusy,
		os.ErrClosed, os.ErrPermission, os.ErrNotExist)
}

func (a *App) GetPreviewSettings() (settings.Preferences, error) {
	s, err := a.appearanceStore()
	if err != nil {
		return settings.Preferences{}, appearanceBoundaryError(err)
	}
	p, err := s.Get()
	if err != nil {
		return settings.Preferences{}, appearanceBoundaryError(err)
	}
	return p, nil
}
func (a *App) UpdatePreviewSettings(revision uint64, theme, locale string) (SettingsMutation, error) {
	s, err := a.appearanceStore()
	if err != nil {
		return SettingsMutation{}, appearanceBoundaryError(err)
	}
	if err = a.ctx.Err(); err != nil {
		return SettingsMutation{}, appearanceBoundaryError(err)
	}
	p, err := s.Update(revision, theme, locale)
	return appearanceResult(p, err)
}

func appearanceResult(p settings.Preferences, err error) (SettingsMutation, error) {
	switch {
	case errors.Is(err, settings.ErrPublicationUnconfirmed):
		return SettingsMutation{}, appearanceBoundaryError(err)
	case err == nil:
		return SettingsMutation{Preferences: p}, nil
	case errors.Is(err, settings.ErrConflict):
		return SettingsMutation{Preferences: p, Conflict: true}, nil
	case errors.Is(err, settings.ErrDurability):
		return SettingsMutation{Preferences: p, DurabilityUncertain: true}, nil
	default:
		return SettingsMutation{}, appearanceBoundaryError(err)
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
