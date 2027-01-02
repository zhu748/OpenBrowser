package main

import (
	"errors"
	"path/filepath"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/proxies"
)

type proxyState struct {
	mu    sync.Mutex
	store *proxies.Store
}
type ProxyMutation struct {
	Proxy               proxies.View `json:"proxy"`
	Conflict            bool         `json:"conflict"`
	DurabilityUncertain bool         `json:"durabilityUncertain"`
}

func (a *App) proxyStore() (*proxies.Store, error) {
	s := a.proxies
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
	s.store, err = proxies.Open(filepath.Join(root, "proxies"), nil)
	return s.store, err
}
func (a *App) ListPreviewProxies() ([]proxies.View, error) {
	s, err := a.proxyStore()
	if err != nil {
		return nil, err
	}
	return s.List()
}
func proxyResult(v proxies.View, err error) (ProxyMutation, error) {
	switch {
	case err == nil:
		return ProxyMutation{Proxy: v}, nil
	case errors.Is(err, proxies.ErrStale):
		return ProxyMutation{Proxy: v, Conflict: true}, nil
	case errors.Is(err, proxies.ErrDurability):
		return ProxyMutation{Proxy: v, DurabilityUncertain: true}, nil
	default:
		return ProxyMutation{}, err
	}
}
func proxyDraft(name, protocol, host string, port int, remark string) proxies.Draft {
	return proxies.Draft{Name: name, Protocol: proxies.Protocol(protocol), Host: host, Port: port, Remark: remark}
}

// The preview exposes only metadata, not credential fields or any network
// testing/connection, browser assignment, endpoint refresh, or rotation.
func (a *App) CreatePreviewProxy(name, protocol, host string, port int, remark string) (ProxyMutation, error) {
	s, err := a.proxyStore()
	if err != nil {
		return ProxyMutation{}, err
	}
	if err = a.ctx.Err(); err != nil {
		return ProxyMutation{}, err
	}
	return proxyResult(s.Create(proxyDraft(name, protocol, host, port, remark), proxies.RetainAuth()))
}
func (a *App) UpdatePreviewProxy(id string, revision uint64, name, protocol, host string, port int, remark string) (ProxyMutation, error) {
	s, err := a.proxyStore()
	if err != nil {
		return ProxyMutation{}, err
	}
	if err = a.ctx.Err(); err != nil {
		return ProxyMutation{}, err
	}
	return proxyResult(s.Update(id, revision, proxyDraft(name, protocol, host, port, remark), proxies.RetainAuth()))
}

// ProxyDeletion reports the outcome of removing a single local proxy record.
type ProxyDeletion struct {
	ID                  string `json:"id"`
	Deleted             bool   `json:"deleted"`
	Conflict            bool   `json:"conflict"`
	InUse               bool   `json:"inUse"`
	DurabilityUncertain bool   `json:"durabilityUncertain"`
}

// DeletePreviewProxy removes an unreferenced proxy record at the expected revision.
func (a *App) DeletePreviewProxy(id string, revision uint64) (ProxyDeletion, error) {
	if err := a.ctx.Err(); err != nil {
		return ProxyDeletion{}, err
	}
	if ps, err := a.profileStore(); err == nil {
		if rows, err := ps.ListProfiles(); err == nil {
			for _, r := range rows {
				if r.ProxyID == id {
					return ProxyDeletion{ID: id, InUse: true}, errors.New("proxy is assigned to an active profile")
				}
			}
		}
	}
	s, err := a.proxyStore()
	if err != nil {
		return ProxyDeletion{}, err
	}
	err = s.Delete(id, revision)
	switch {
	case err == nil:
		return ProxyDeletion{ID: id, Deleted: true}, nil
	case errors.Is(err, proxies.ErrStale):
		return ProxyDeletion{ID: id, Conflict: true}, nil
	case errors.Is(err, proxies.ErrDurability):
		return ProxyDeletion{ID: id, Deleted: true, DurabilityUncertain: true}, nil
	default:
		return ProxyDeletion{}, err
	}
}
func (a *App) closeProxies() {
	p := a.proxies
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.store != nil {
		_ = p.store.Close()
		p.store = nil
	}
}
