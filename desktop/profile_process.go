package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// A preview profile can launch only the exact locally verified release it
// previously selected. The renderer may not pass executable paths, flags,
// arbitrary URLs, credentials, identity overrides, or raw browser configuration.
type executableStore interface {
	Inspect(kernels.InstallRef) (kernels.Installed, error)
	CheckedExecutable(context.Context, kernels.InstallRef) (string, error)
}
type processService interface {
	Start(context.Context, processes.LaunchSpec) (processes.Status, error)
	Stop(context.Context, string) error
	Shutdown(context.Context) error
	List() []processes.Status
}
type bridgeEntry struct {
	close func()
}
type processState struct {
	// bridges holds loopback proxy bridges by profile ID; each closes when
	// its profile exits or the application shuts down.
	bridges map[string]*bridgeEntry
	mu      sync.Mutex
	manager processService
}
type ProfileProcessView struct {
	ProfileID          string `json:"profileId"`
	State              string `json:"state"`
	PID                int    `json:"pid"`
	ExitCode           int    `json:"exitCode"`
	StartedAt          string `json:"startedAt"`
	EndedAt            string `json:"endedAt,omitempty"`
	Detail             string `json:"detail,omitempty"`
	CleanupUnconfirmed bool   `json:"cleanupUnconfirmed,omitempty"`
	HistoryStatus      string `json:"historyStatus,omitempty"`
	// ExtensionsLoaded counts assigned packages the kernel reported enabled;
	// ExtensionFailures names refused packages by store id prefix, one per
	// line. The view stays comparable for the existing revision checks.
	ExtensionsLoaded  int    `json:"extensionsLoaded,omitempty"`
	ExtensionFailures string `json:"extensionFailures,omitempty"`
}

func processView(s processes.Status) ProfileProcessView {
	var ended string
	if !s.EndedAt.IsZero() {
		ended = s.EndedAt.UTC().Format(time.RFC3339Nano)
	}
	return ProfileProcessView{ProfileID: s.ProfileID, State: string(s.State), PID: s.PID, ExitCode: s.ExitCode, StartedAt: s.StartedAt.UTC().Format(time.RFC3339Nano), EndedAt: ended, Detail: publicProcessDetail(s), CleanupUnconfirmed: s.CleanupUnconfirmed,
		ExtensionsLoaded: s.ExtensionsLoaded, ExtensionFailures: strings.Join(s.ExtensionFailures, "\n")}
}
func (a *App) processManager(s *profiledb.Store) (processService, error) {
	p := a.processes
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, err
	}
	if p.manager != nil {
		return p.manager, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, err
	}
	manager, err := processes.New(filepath.Join(root, "kernels", "versions"), s.DataRoot())
	if err != nil {
		return nil, err
	}
	p.manager = manager
	return p.manager, nil
}

// StartPreviewProfile resolves the record by its optimistic revision under
// the same business lock as metadata changes. Browser data and installed
// package identity are fixed; start never upgrades or regenerates them.
func (a *App) StartPreviewProfile(id string, revision uint64) (ProfileProcessView, error) {
	s, err := a.profileStore()
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = ctx.Err(); err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	p, err := s.GetProfile(id)
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	if p.Revision != revision {
		return ProfileProcessView{}, profiledb.ErrStale
	}
	if p.Archived {
		return ProfileProcessView{}, profiledb.ErrProfileArchived
	}
	installs, err := a.installStore()
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	verifier, ok := installs.(executableStore)
	if !ok {
		return ProfileProcessView{}, errors.New("verified executable service unavailable")
	}
	kernel, err := familyKernel(string(p.Family))
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	ref := kernels.InstallRef{Kernel: kernel, SHA256: p.KernelDigest}
	installed, err := verifier.Inspect(ref)
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	if installed.Ref != ref || installed.Tag != p.Version {
		return ProfileProcessView{}, errors.New("locked release generation no longer matches profile")
	}
	exe, err := verifier.CheckedExecutable(ctx, ref)
	if err != nil {
		return ProfileProcessView{}, publicPreviewLaunchError(err)
	}
	dir, err := s.PrepareDataDir(id, revision)
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	manager, err := a.processManager(s)
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	for _, st := range manager.List() {
		if st.ProfileID == id && (st.State == processes.Running || st.State == processes.Stopping) {
			return ProfileProcessView{}, publicPreviewProcessError(processes.ErrBusy, errPreviewLaunchUnavailable)
		}
	}
	// The runtime plan is derived from the stored identity on every launch.
	// Launch never writes the identity back; an invalid stored identity is a
	// launch refusal, not a silent fallback.
	proxy, closer, err := a.launchProxy(id, p.ProxyID)
	if err != nil {
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	plan, err := kernelcfg.PlanForFamily(kernelcfg.Family(p.Family), p.Fingerprint, p.Version, filepath.Dir(exe), proxy)
	if err != nil {
		if closer != nil {
			a.releaseBridge(id, closer)
		}
		return ProfileProcessView{}, publicPreviewProcessError(fingerprintBoundaryError(err), errPreviewLaunchUnavailable)
	}
	extDirs, extRoot, err := a.launchExtensions(extensionIDsOf(p))
	if err != nil {
		if closer != nil {
			a.releaseBridge(id, closer)
		}
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	spec := processes.LaunchSpec{ProfileID: id, Family: processes.Family(p.Family), Executable: exe, DataDir: dir, OpenBlankPage: bool(p.OpenBlankPage),
		KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
		KernelPrefsReset: p.Family == profiledb.Firefox && p.Fingerprint == nil,
		Extensions:       extDirs, ExtensionRoot: extRoot,
		// Both kernels expose a local automation endpoint (Chromium DevTools,
		// Camoucat WebDriver BiDi) so tabs can be listed, opened and closed
		// and cookies exported or imported; no page content is injected.
		Automation: true}
	state, err := manager.Start(ctx, spec)
	if err != nil {
		if closer != nil {
			a.releaseBridge(id, closer)
		}
		return ProfileProcessView{}, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	if closer != nil {
		a.closeBridgeOnExit(manager, id, closer)
	}
	view := processView(state)
	if state.State == processes.Running {
		// History is a separate local commit after a proven successful start.
		// Failure here must not turn an owned running process into a false
		// failed launch or cause automatic retry/duplicate browser creation.
		view.HistoryStatus = "unconfirmed"
		if a.recordWorkspaceStart(p, state) == nil {
			view.HistoryStatus = "recorded"
		}
	}
	return view, nil
}
func (a *App) StopPreviewProfile(id string) error {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	if m == nil {
		return processes.ErrUnknown
	}
	ctx, cancel := context.WithTimeout(a.ctx, 15*time.Second)
	defer cancel()
	return publicPreviewProcessError(m.Stop(ctx, id), errPreviewStopUnavailable)
}
func (a *App) ListPreviewProcesses() []ProfileProcessView {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	rows := []ProfileProcessView{}
	if m != nil {
		for _, v := range m.List() {
			rows = append(rows, processView(v))
		}
	}
	return rows
}
func (a *App) closeProcesses() {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	if m == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := m.Shutdown(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "OpenBrowser preview: browser cleanup not confirmed; profile may need recovery", err)
	}
	// Close any proxy bridge that outlived its profile's exit event.
	a.processes.mu.Lock()
	bridges := a.processes.bridges
	a.processes.bridges = nil
	a.processes.mu.Unlock()
	for _, b := range bridges {
		b.close()
	}
}

type ProfileRecoveryView struct {
	ProfileID string `json:"profileId"`
	State     string `json:"state"`
}

// ListPreviewRecoveries is a read-only check of persistent ownership markers.
// It never guesses a process PID, creates a lease, clears a marker, or adopts
// a process after host restart. Absence of a marker is not a system-wide
// assertion that no unrelated browser exists.
func (a *App) ListPreviewRecoveries() ([]ProfileRecoveryView, error) {
	s, err := a.profileStore()
	if err != nil {
		return nil, publicPreviewProcessError(err, errPreviewRecoveryUnavailable)
	}
	rows, err := s.ListProfiles()
	if err != nil {
		return nil, publicPreviewProcessError(err, errPreviewRecoveryUnavailable)
	}
	a.processes.mu.Lock()
	manager := a.processes.manager
	a.processes.mu.Unlock()
	known := map[string]processes.Status{}
	if manager != nil {
		for _, v := range manager.List() {
			known[v.ProfileID] = v
		}
	}
	if err = a.ctx.Err(); err != nil {
		return nil, publicPreviewProcessError(err, errPreviewRecoveryUnavailable)
	}
	dirs, err := s.PrepareDataDirs(rows)
	if err != nil {
		return nil, publicPreviewProcessError(err, errPreviewRecoveryUnavailable)
	}
	out := make([]ProfileRecoveryView, 0)
	for _, p := range rows {
		if err = a.ctx.Err(); err != nil {
			return nil, publicPreviewProcessError(err, errPreviewRecoveryUnavailable)
		}
		if v, ok := known[p.ID]; ok {
			if v.CleanupUnconfirmed {
				out = append(out, ProfileRecoveryView{p.ID, "required"})
				continue
			}
			if v.State == processes.Running || v.State == processes.Stopping {
				continue
			}
		}
		dir, ok := dirs[p.ID]
		if !ok {
			out = append(out, ProfileRecoveryView{p.ID, "unknown"})
			continue
		}
		e := processes.CheckManagedProfileRecovery(s.DataRoot(), dir)
		if errors.Is(e, processes.ErrRecoveryRequired) {
			out = append(out, ProfileRecoveryView{p.ID, "required"})
		} else if e != nil {
			out = append(out, ProfileRecoveryView{p.ID, "unknown"})
		}
	}
	return out, nil
}
