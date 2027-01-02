package main

import (
	"context"
	"path/filepath"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/windowsync"
)

type windowSyncState struct {
	mu  sync.Mutex
	svc *windowsync.Service
}

func (a *App) windowSyncDriver() (windowsync.BrowserDriver, error) {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	drv, ok := m.(windowsync.BrowserDriver)
	if !ok || m == nil {
		return nil, errTabsUnavailable
	}
	return drv, nil
}

func (a *App) windowSyncService() (*windowsync.Service, error) {
	st := a.windowSync
	st.mu.Lock()
	defer st.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, err
	}
	if st.svc != nil {
		return st.svc, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, err
	}
	svc, err := windowsync.Open(filepath.Join(root, "windowsync"), a.windowSyncDriver)
	if err != nil {
		return nil, err
	}
	st.svc = svc
	return svc, nil
}

func (a *App) closeWindowSync() {
	st := a.windowSync
	st.mu.Lock()
	svc := st.svc
	st.svc = nil
	st.mu.Unlock()
	if svc != nil {
		svc.Close()
	}
}

func (a *App) GetWindowSyncStatus() (windowsync.Status, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.Status{}, err
	}
	return svc.Status(), nil
}

func (a *App) SaveWindowSyncPrefs(prefs windowsync.Prefs) (windowsync.Prefs, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.Prefs{}, err
	}
	return svc.SavePrefs(prefs)
}

func (a *App) StartWindowSync(masterID string, followerIDs []string, prefs windowsync.Prefs) (windowsync.Status, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.Status{}, err
	}
	return svc.Start(a.ctx, masterID, followerIDs, prefs)
}

func (a *App) StopWindowSync() (windowsync.Status, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.Status{}, err
	}
	return svc.Stop(), nil
}

func (a *App) WindowSyncOpenSites(targetIDs []string, urls []string) (windowsync.ActionReport, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.ActionReport{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	return svc.OpenSites(ctx, targetIDs, urls)
}

func (a *App) WindowSyncSendText(targetIDs []string, mode, selector string, lines []string) (windowsync.ActionReport, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.ActionReport{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	return svc.SendText(ctx, targetIDs, mode, selector, lines)
}

func (a *App) WindowSyncReloadAll(targetIDs []string) (windowsync.ActionReport, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.ActionReport{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	return svc.ReloadAll(ctx, targetIDs)
}

func (a *App) WindowSyncCloseExtraTabs(targetIDs []string) (windowsync.ActionReport, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.ActionReport{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	return svc.CloseExtraTabs(ctx, targetIDs)
}

func (a *App) WindowSyncApplyLayout(targetIDs []string, mode string) (windowsync.ActionReport, error) {
	svc, err := a.windowSyncService()
	if err != nil {
		return windowsync.ActionReport{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	return svc.ApplyLayout(ctx, targetIDs, mode)
}
