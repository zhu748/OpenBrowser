package main

import (
	"context"
	"errors"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
	"github.com/zhu748/OpenBrowser/desktop/internal/localapi"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/windowsync"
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

// ResetPreviewLocalAPIToken rotates the active listener's bearer token
// atomically, revoking prior tokens immediately.
func (a *App) ResetPreviewLocalAPIToken() (LocalAPIEnabled, error) {
	state := a.localAPI
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.server == nil {
		return LocalAPIEnabled{}, errors.New("local API is not enabled")
	}
	select {
	case <-state.server.Done():
		state.server = nil
		return LocalAPIEnabled{}, errors.New("local API is not enabled")
	default:
	}
	token, err := state.server.RotateToken()
	if err != nil {
		return LocalAPIEnabled{}, err
	}
	return LocalAPIEnabled{LocalAPIStatus{true, state.server.Address(), false}, token}, nil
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

func (c *localAPIController) NavigateTab(ctx context.Context, id, target, url string) (processes.Tab, error) {
	drv, err := c.a.automationBrowserDriver()
	if err != nil {
		return processes.Tab{}, err
	}
	return drv.NavigateTab(ctx, id, target, url)
}

func (c *localAPIController) ReloadTab(ctx context.Context, id, target string) error {
	drv, err := c.a.automationBrowserDriver()
	if err != nil {
		return err
	}
	return drv.ReloadTab(ctx, id, target)
}

func (c *localAPIController) EvalRead(ctx context.Context, id, target, expression string) (string, error) {
	drv, err := c.a.automationBrowserDriver()
	if err != nil {
		return "", err
	}
	return drv.EvalRead(ctx, id, target, expression)
}

func (c *localAPIController) ListAutomationTasks(_ context.Context) ([]automation.Task, error) {
	return c.a.ListAutomationTasks()
}

func (c *localAPIController) RunAutomationTask(_ context.Context, taskID string) ([]automation.Run, error) {
	return c.a.RunAutomationTask(taskID)
}

func (c *localAPIController) WindowSyncStatus(_ context.Context) (windowsync.Status, error) {
	return c.a.GetWindowSyncStatus()
}
