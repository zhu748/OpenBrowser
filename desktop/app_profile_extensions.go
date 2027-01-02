package main

import (
	"errors"
	"path/filepath"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// SetPreviewProfileExtensions replaces the extension assignment of a
// Chromium profile. Every package must exist in the local extension store;
// the profile store refuses other kernel families (they cannot load
// unpacked extensions through a public kernel interface).
func (a *App) SetPreviewProfileExtensions(id string, expected uint64, extensionIDs []string) (ProxyBindingMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	if len(extensionIDs) > 0 {
		store, err := a.extensionStore()
		if err != nil {
			return ProxyBindingMutation{}, extensionBoundaryError(err)
		}
		for _, xid := range extensionIDs {
			if _, err := store.ContentDir(xid); err != nil {
				return ProxyBindingMutation{}, ErrExtensionNotFound
			}
		}
	}
	p, err := s.SetProfileExtensions(id, expected, extensionIDs)
	if err != nil && !errors.Is(err, profiledb.ErrDurabilityUncertain) {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable,
			profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrInvalid, profiledb.ErrBusy, profiledb.ErrCorrupt, profiledb.ErrExtensionsUnsupported, profiledb.ErrProfileArchived)
	}
	return ProxyBindingMutation{Profile: profileView(p), DurabilityUncertain: err != nil}, nil
}

// launchExtensions resolves assigned packages into verified content
// directories inside the managed store root. No path outside that root can
// reach a launch.
func (a *App) launchExtensions(ids []string) (dirs []string, root string, err error) {
	if len(ids) == 0 {
		return nil, "", nil
	}
	store, err := a.extensionStore()
	if err != nil {
		return nil, "", err
	}
	for _, id := range ids {
		dir, err := store.ContentDir(id)
		if err != nil {
			return nil, "", ErrExtensionNotFound
		}
		dirs = append(dirs, dir)
	}
	first, err := store.ContentDir(ids[0])
	if err != nil {
		return nil, "", err
	}
	return dirs, filepath.Dir(filepath.Dir(first)), nil
}
