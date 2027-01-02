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
	ctx              context.Context
	cancel           context.CancelFunc
	catalog          CatalogService
	tasks            *kernelTasks
	profiles         *profileState
	processes        *processState
	settings         *settingsState
	localAPI         *localAPIState
	proxies          *proxyState
	templates        *templateState
	accounts         *accountState
	extensions       *extensionState
	migration        *migrationState
	workspaceCatalog *workspaceCatalogState
	automation       *automationState
	windowSync       *windowSyncState
	agent            *agentState
	transfer         *transferState
	localKernel      *localKernelState
}

func NewApp(catalog CatalogService) *App {
	ctx, cancel := context.WithCancel(context.Background())
	return &App{ctx: ctx, cancel: cancel, catalog: catalog, tasks: newKernelTasks(), profiles: &profileState{}, processes: &processState{}, settings: &settingsState{}, localAPI: &localAPIState{}, proxies: &proxyState{}, templates: &templateState{}, accounts: &accountState{}, extensions: &extensionState{}, migration: &migrationState{}, workspaceCatalog: &workspaceCatalogState{}, automation: &automationState{}, windowSync: &windowSyncState{}, agent: &agentState{}, transfer: &transferState{}, localKernel: &localKernelState{}}
}

func (a *App) shutdown(_ context.Context) {
	a.cancel()
	a.closeWindowSync()
	a.closeAgent()
	a.closeAutomation()
	a.closeTransfer()
	a.DisablePreviewLocalAPI()
	a.closeProcesses()
	a.waitKernelTasks(5 * time.Second)
	a.closeWorkspaceCatalog()
	a.closeProfiles()
	a.closeSettings()
	a.closeProxies()
	a.closeTemplates()
	a.closeAccounts()
	a.closeExtensions()
}

// ListKernelVersions exposes exactly the current host's verified official
// portable release entries; neither a URL nor a platform is renderer-controlled.
type KernelVersion struct {
	Kernel      string        `json:"kernel"`
	Tag         string        `json:"tag"`
	PublishedAt string        `json:"publishedAt"`
	Prerelease  bool          `json:"prerelease"`
	Asset       kernels.Asset `json:"asset"`
}

func (a *App) ListKernelVersions(kernel string) ([]KernelVersion, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 60*time.Second)
	defer cancel()
	versions, err := a.catalog.List(ctx, kernels.KernelID(kernel), kernels.HostPlatform())
	if err != nil {
		return nil, kernelCatalogBoundaryError(err)
	}
	out := make([]KernelVersion, 0, len(versions))
	for _, v := range versions {
		out = append(out, KernelVersion{string(v.Kernel), v.Tag, v.PublishedAt.UTC().Format(time.RFC3339Nano), v.Prerelease, v.Asset})
	}
	return out, nil
}
