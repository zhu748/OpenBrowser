package main

import (
	"errors"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/proxies"
)

// ProxyBindingMutation reports a profile↔proxy binding change.
type ProxyBindingMutation struct {
	Profile             ProfileView `json:"profile"`
	DurabilityUncertain bool        `json:"durabilityUncertain"`
}

// ErrProxyNotFound marks a reference to a proxy record that no longer exists.
var ErrProxyNotFound = errors.New("proxy record not found")

// SetPreviewProfileProxy binds a profile to an existing proxy record, or
// unbinds it with an empty proxyID. The record must exist in the local proxy
// store at the time of binding; the store only keeps the identifier.
func (a *App) SetPreviewProfileProxy(id string, expected uint64, proxyID string) (ProxyBindingMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	if proxyID != "" {
		ps, err := a.proxyStore()
		if err != nil {
			return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
		if _, err := ps.Get(proxyID); err != nil {
			if errors.Is(err, proxies.ErrNotFound) {
				return ProxyBindingMutation{}, ErrProxyNotFound
			}
			return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
	}
	p, err := s.SetProfileProxy(id, expected, proxyID)
	if err != nil && !errors.Is(err, profiledb.ErrDurabilityUncertain) {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable,
			profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrInvalid, profiledb.ErrBusy, profiledb.ErrCorrupt)
	}
	return ProxyBindingMutation{Profile: profileView(p), DurabilityUncertain: err != nil}, nil
}

// profileLaunchProxy resolves the profile's bound proxy into the normalized
// form the kernel adapters accept. An authenticated proxy is reported as
// unsupported at launch rather than silently dropping its credentials.
func (a *App) profileLaunchProxy(proxyID string) (*kernelcfg.Proxy, error) {
	if proxyID == "" {
		return nil, nil
	}
	ps, err := a.proxyStore()
	if err != nil {
		return nil, err
	}
	view, err := ps.Get(proxyID)
	if err != nil {
		return nil, ErrProxyNotFound
	}
	if view.Authenticated {
		return nil, errAuthenticatedProxyLaunch
	}
	scheme := string(view.Protocol)
	if scheme == "https" {
		scheme = "http"
	}
	return &kernelcfg.Proxy{Scheme: scheme, Host: view.Host, Port: view.Port}, nil
}

// errAuthenticatedProxyLaunch is returned until a local authenticated proxy
// bridge exists; credentials are never sent to a kernel that cannot use them.
var errAuthenticatedProxyLaunch = errors.New("authenticated proxies are not supported at launch yet")
