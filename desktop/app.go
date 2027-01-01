package main

import (
	"context"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

// CatalogService keeps the desktop binding independent from HTTP and OS code.
type CatalogService interface {
	List(context.Context, kernels.KernelID, kernels.Platform) ([]kernels.Version, error)
}

type App struct {
	ctx     context.Context
	cancel  context.CancelFunc
	catalog CatalogService
}

func NewApp(catalog CatalogService) *App {
	ctx, cancel := context.WithCancel(context.Background())
	return &App{ctx: ctx, cancel: cancel, catalog: catalog}
}

func (a *App) shutdown(_ context.Context) { a.cancel() }

// ListKernelVersions exposes exactly the current host's verified official
// portable release entries; neither a URL nor a platform is renderer-controlled.
func (a *App) ListKernelVersions(kernel string) ([]kernels.Version, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 60*time.Second)
	defer cancel()
	return a.catalog.List(ctx, kernels.KernelID(kernel), kernels.HostPlatform())
}
