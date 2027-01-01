package main

import (
	"errors"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/localapi"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

type localAPIState struct {
	mu     sync.Mutex
	server *localapi.Server
}
type LocalAPIStatus struct {
	Enabled  bool   `json:"enabled"`
	Address  string `json:"address,omitempty"`
	ReadOnly bool   `json:"readOnly"`
}
type LocalAPIEnabled struct {
	Status LocalAPIStatus `json:"status"`
	Token  string         `json:"token"`
}

// EnablePreviewLocalAPI is an explicitly invoked local owner action. The
// ephemeral bearer token is returned once; no token appears in status, URLs,
// logs, persisted settings or automatic app initialization.
func (a *App) EnablePreviewLocalAPI() (LocalAPIEnabled, error) {
	if err := a.ctx.Err(); err != nil {
		return LocalAPIEnabled{}, err
	}
	store, err := a.profileStore()
	if err != nil {
		return LocalAPIEnabled{}, err
	}
	state := a.localAPI
	state.mu.Lock()
	defer state.mu.Unlock()
	if err = a.ctx.Err(); err != nil {
		return LocalAPIEnabled{}, err
	}
	if state.server != nil {
		select {
		case <-state.server.Done():
			state.server = nil
		default:
			return LocalAPIEnabled{}, errors.New("preview local API is already enabled; disable first to rotate the token")
		}
	}
	source, err := localapi.FromStores(store, func() []processes.Status {
		a.processes.mu.Lock()
		manager := a.processes.manager
		a.processes.mu.Unlock()
		if manager == nil {
			return nil
		}
		return manager.List()
	})
	if err != nil {
		return LocalAPIEnabled{}, err
	}
	server, token, err := localapi.Start(a.ctx, source)
	if err != nil {
		return LocalAPIEnabled{}, err
	}
	state.server = server
	return LocalAPIEnabled{LocalAPIStatus{true, server.Address(), true}, token}, nil
}
func (a *App) GetPreviewLocalAPIStatus() LocalAPIStatus {
	state := a.localAPI
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.server == nil {
		return LocalAPIStatus{ReadOnly: true}
	}
	select {
	case <-state.server.Done():
		state.server = nil
		return LocalAPIStatus{ReadOnly: true}
	default:
		return LocalAPIStatus{true, state.server.Address(), true}
	}
}
func (a *App) DisablePreviewLocalAPI() {
	state := a.localAPI
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.server != nil {
		state.server.Close()
		state.server = nil
	}
}
