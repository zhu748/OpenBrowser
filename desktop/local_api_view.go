package main

import (
	"context"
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
	server, token, err := localapi.StartWithController(a.ctx, source, &localAPIController{a})
	if err != nil {
		return LocalAPIEnabled{}, err
	}
	state.server = server
	return LocalAPIEnabled{LocalAPIStatus{true, server.Address(), false}, token}, nil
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
		return LocalAPIStatus{true, state.server.Address(), false}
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

// localAPIController adapts the local API's per-profile operations to the
// same bindings and supervisor the renderer uses. The profile revision is
// read from the store at call time; no caller-supplied revision, path or
// flag reaches a launch.
type localAPIController struct {
	a *App
}

func (c *localAPIController) StartProfile(ctx context.Context, id string) error {
	if err := c.a.ctx.Err(); err != nil {
		return err
	}
	store, err := c.a.profileStore()
	if err != nil {
		return err
	}
	p, err := store.GetProfile(id)
	if err != nil {
		return err
	}
	_, err = c.a.StartPreviewProfile(id, p.Revision)
	return err
}

func (c *localAPIController) StopProfile(ctx context.Context, id string) error {
	if err := c.a.ctx.Err(); err != nil {
		return err
	}
	return c.a.StopPreviewProfile(id)
}

func (c *localAPIController) ListTabs(ctx context.Context, id string) ([]processes.Tab, error) {
	t, err := c.a.tabsService()
	if err != nil {
		return nil, err
	}
	return t.ListTabs(ctx, id)
}

func (c *localAPIController) OpenTab(ctx context.Context, id string, url string) (processes.Tab, error) {
	t, err := c.a.tabsService()
	if err != nil {
		return processes.Tab{}, err
	}
	return t.OpenTab(ctx, id, url)
}

func (c *localAPIController) CloseTab(ctx context.Context, id, target string) error {
	t, err := c.a.tabsService()
	if err != nil {
		return err
	}
	return t.CloseTab(ctx, id, target)
}

func (c *localAPIController) ExportCookies(ctx context.Context, id string) ([]processes.Cookie, error) {
	s, err := c.a.cookieService()
	if err != nil {
		return nil, err
	}
	return s.ExportCookies(ctx, id)
}

func (c *localAPIController) ImportCookies(ctx context.Context, id string, cookies []processes.Cookie) error {
	s, err := c.a.cookieService()
	if err != nil {
		return err
	}
	return s.ImportCookies(ctx, id, cookies)
}
