package main

import (
	"context"
	"errors"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// PreviewTab is one page target of a running profile.
type PreviewTab struct {
	ID    string `json:"id"`
	URL   string `json:"url"`
	Title string `json:"title"`
}

var errTabsUnavailable = errors.New("tabs are available for a running Chromium profile")

// tabsCapable is implemented by the real supervisor.
type tabsCapable interface {
	ListTabs(context.Context, string) ([]processes.Tab, error)
	OpenTab(context.Context, string, string) (processes.Tab, error)
	CloseTab(context.Context, string, string) error
}

func (a *App) tabsService() (tabsCapable, error) {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	t, ok := m.(tabsCapable)
	if !ok || m == nil {
		return nil, errTabsUnavailable
	}
	return t, nil
}

func tabViews(tabs []processes.Tab) []PreviewTab {
	out := make([]PreviewTab, 0, len(tabs))
	for _, t := range tabs {
		out = append(out, PreviewTab{ID: t.ID, URL: t.URL, Title: t.Title})
	}
	return out
}

// ListPreviewProfileTabs lists the page targets of a running profile through
// the kernel's local automation endpoint.
func (a *App) ListPreviewProfileTabs(id string) ([]PreviewTab, error) {
	t, err := a.tabsService()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	tabs, err := t.ListTabs(ctx, id)
	if err != nil {
		return nil, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	return tabViews(tabs), nil
}

// OpenPreviewProfileTab opens an absolute http(s) URL in a new tab.
func (a *App) OpenPreviewProfileTab(id, rawURL string) (PreviewTab, error) {
	t, err := a.tabsService()
	if err != nil {
		return PreviewTab{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	tab, err := t.OpenTab(ctx, id, rawURL)
	if err != nil {
		return PreviewTab{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	return PreviewTab{ID: tab.ID, URL: tab.URL, Title: tab.Title}, nil
}

// ClosePreviewProfileTab closes one tab target.
func (a *App) ClosePreviewProfileTab(id, target string) error {
	t, err := a.tabsService()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	return publicPreviewProcessError(t.CloseTab(ctx, id, target), errPreviewLaunchUnavailable)
}
