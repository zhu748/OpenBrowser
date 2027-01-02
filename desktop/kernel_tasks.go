package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

// installStore is deliberately not a renderer binding. Only trusted catalog
// records are passed to storage; the renderer can never supply a file/URL.
type installStore interface {
	Install(context.Context, kernels.Version, kernels.Progress) (kernels.Installed, error)
	InstalledVersionsContext(context.Context) ([]kernels.Installed, error)
}

type InstalledKernel struct {
	PayloadBytes    *int64 `json:"payloadBytes,omitempty"`
	Kernel          string `json:"kernel"`
	Tag             string `json:"tag"`
	SHA256          string `json:"sha256"`
	State           string `json:"state"`
	Error           string `json:"error,omitempty"`
	PrereleaseKnown bool   `json:"prereleaseKnown"`
	Prerelease      bool   `json:"prerelease"`
}

type KernelInstallStatus struct {
	ID       string `json:"id"`
	Kernel   string `json:"kernel"`
	Tag      string `json:"tag"`
	State    string `json:"state"`
	Received int64  `json:"received"`
	Total    int64  `json:"total"`
	Error    string `json:"error,omitempty"`
}
type kernelJob struct {
	status KernelInstallStatus
	ref    kernels.InstallRef
	cancel context.CancelFunc
	done   chan struct{}
}
type inventoryRun struct {
	generation uint64
	waiters    int
	done       chan struct{}
	rows       []InstalledKernel
	err        error
}
type kernelTasks struct {
	mu              sync.Mutex
	store           installStore
	jobs            map[string]*kernelJob
	blocked         map[kernels.InstallRef]struct{} // exact prior uncertain publications; retained for this store session
	order           []string
	inventory       *inventoryRun
	generation      uint64
	cacheGeneration uint64 // all started installs, including failure and cancellation
	clearing        bool   // active cache clear; blocks new installs and removals
	cacheRoot       string // fixed by normal app initialization; never renderer supplied
}

func newKernelTasks() *kernelTasks {
	return &kernelTasks{jobs: make(map[string]*kernelJob), blocked: make(map[kernels.InstallRef]struct{})}
}

// Preview must never open the production Electron application's data root.
func previewDataRoot() (string, error) {
	root, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(root) {
		return "", errors.New("user config directory is not absolute")
	}
	return preparePreviewRoot(root)
}

func (a *App) installStore() (installStore, error) {
	t := a.tasks
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.store != nil {
		return t.store, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, err
	}
	cacheRoot := filepath.Join(root, "kernel-cache")
	cache, err := kernels.NewCache(cacheRoot)
	if err != nil {
		return nil, err
	}
	store, err := kernels.NewStore(filepath.Join(root, "kernels"), cache)
	if err != nil {
		return nil, err
	}
	t.store = store
	t.cacheRoot = cacheRoot
	return store, nil
}

func (a *App) ListInstalledKernels() ([]InstalledKernel, error) {
	if err := a.ctx.Err(); err != nil {
		return nil, err
	}
	store, err := a.installStore()
	if err != nil {
		return nil, kernelStoreBoundaryError(err)
	}
	t := a.tasks
	t.mu.Lock()
	if run := t.inventory; run != nil && run.generation == t.generation {
		run.waiters++
		t.mu.Unlock()
		select {
		case <-run.done:
			return run.rows, run.err
		case <-a.ctx.Done():
			return nil, a.ctx.Err()
		}
	}
	run := &inventoryRun{generation: t.generation, done: make(chan struct{})}
	t.inventory = run
	t.mu.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	versions, err := store.InstalledVersionsContext(ctx)
	if err == nil {
		run.rows = make([]InstalledKernel, 0, len(versions))
		for _, v := range versions {
			var size *int64
			if v.Integrity == "verified" && v.VerifiedPayloadBytes > 0 {
				size = &v.VerifiedPayloadBytes
			}
			run.rows = append(run.rows, InstalledKernel{PayloadBytes: size, Kernel: string(v.Ref.Kernel), Tag: v.Tag, SHA256: v.Ref.SHA256, State: v.Integrity, Error: kernelInventoryDiagnostic(v), PrereleaseKnown: v.PrereleaseKnown, Prerelease: v.Prerelease})
		}
	}
	run.err = kernelStoreBoundaryError(err)
	t.mu.Lock()
	// A scan can finish after an install publishes (including a publication
	// with uncertain durability). Never present its older emptiness/verified
	// rows as the current inventory to either the owner or coalesced waiters.
	// A later explicit refresh performs one new scan; no unbounded retries.
	if e := ctx.Err(); e != nil {
		run.rows, run.err = nil, kernelStoreBoundaryError(e)
	} else if run.err == nil && t.generation != run.generation {
		run.rows, run.err = nil, errKernelInventoryChanged
	}
	if t.inventory == run {
		t.inventory = nil
	}
	close(run.done)
	t.mu.Unlock()
	return run.rows, run.err
}

func (a *App) findInstallVersion(ctx context.Context, kernel, tag, sha string, acceptPrerelease bool) (kernels.Version, error) {
	if kernel != string(kernels.FingerprintChromium) && kernel != string(kernels.Camoucat) {
		return kernels.Version{}, errors.New("unknown kernel")
	}
	if len(tag) > 128 || tag == "" || len(sha) != 64 {
		return kernels.Version{}, errors.New("invalid release selection")
	}
	list, err := a.catalog.List(ctx, kernels.KernelID(kernel), kernels.HostPlatform())
	if err != nil {
		return kernels.Version{}, kernelCatalogBoundaryError(err)
	}
	for _, v := range list {
		if string(v.Kernel) == kernel && v.Tag == tag && v.Asset.SHA256 == sha {
			if v.Prerelease && !acceptPrerelease {
				return kernels.Version{}, errors.New("prerelease requires explicit confirmation")
			}
			return v, nil
		}
	}
	return kernels.Version{}, errors.New("selected release changed or is unavailable; refresh the catalog")
}

// BeginKernelInstall starts one explicitly selected official version. It does
// not activate a version, change profiles, or launch a browser.
func (a *App) BeginKernelInstall(kernel, tag, sha string, acceptPrerelease bool) (KernelInstallStatus, error) {
	if err := a.ctx.Err(); err != nil {
		return KernelInstallStatus{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 60*time.Second)
	v, err := a.findInstallVersion(ctx, kernel, tag, sha, acceptPrerelease)
	cancel()
	if err != nil {
		return KernelInstallStatus{}, err
	}
	store, err := a.installStore()
	if err != nil {
		return KernelInstallStatus{}, kernelStoreBoundaryError(err)
	}
	t := a.tasks
	t.mu.Lock()
	defer t.mu.Unlock()
	if err = a.ctx.Err(); err != nil {
		return KernelInstallStatus{}, err
	}
	if t.clearing {
		return KernelInstallStatus{}, errKernelBusy
	}
	ref := kernels.InstallRef{Kernel: v.Kernel, SHA256: v.Asset.SHA256}
	if _, unresolved := t.blocked[ref]; unresolved || len(t.blocked) >= 64 {
		return KernelInstallStatus{}, kernels.ErrInstallPublicationUnconfirmed
	}
	active := 0
	for _, job := range t.jobs {
		switch job.status.State {
		case "downloading", "installing", "cancelling":
			active++
			if job.ref == ref || job.status.Kernel == kernel && job.status.Tag == tag {
				return KernelInstallStatus{}, errors.New("this release already has an active installation")
			}
		}
	}
	if active >= 2 {
		return KernelInstallStatus{}, errors.New("two installations already active")
	}
	for len(t.order) >= 64 {
		removed := false
		for i, id := range t.order {
			j := t.jobs[id]
			if j.status.State == "installed" || j.status.State == "failed" || j.status.State == "cancelled" || j.status.State == "published_unconfirmed" || j.status.State == "publication_unconfirmed" {
				delete(t.jobs, id)
				t.order = append(t.order[:i], t.order[i+1:]...)
				removed = true
				break
			}
		}
		if !removed {
			break
		}
	}
	var idBytes [16]byte
	if _, err = rand.Read(idBytes[:]); err != nil {
		return KernelInstallStatus{}, errKernelInstallUnavailable
	}
	id := hex.EncodeToString(idBytes[:])
	if _, exists := t.jobs[id]; exists {
		return KernelInstallStatus{}, errors.New("installation ID collision")
	}
	jobCtx, jobCancel := context.WithCancel(a.ctx)
	job := &kernelJob{ref: ref, status: KernelInstallStatus{ID: id, Kernel: kernel, Tag: tag, State: "downloading", Total: v.Asset.Size}, cancel: jobCancel, done: make(chan struct{})}
	t.jobs[id] = job
	t.cacheGeneration++
	t.order = append(t.order, id)
	go func() {
		defer jobCancel()
		defer close(job.done)
		installed, err := store.Install(jobCtx, v, func(done, total int64) {
			t.mu.Lock()
			defer t.mu.Unlock()
			if total > 0 && done >= 0 && done <= total {
				job.status.Received = done
				job.status.Total = total
				if done == total && job.status.State != "cancelling" {
					job.status.State = "installing"
				}
			}
		})
		if err == nil && (installed.Ref != (kernels.InstallRef{Kernel: v.Kernel, SHA256: v.Asset.SHA256}) || installed.Tag != v.Tag || installed.Integrity != "verified") {
			err = errKernelGenerationMismatch
		}
		t.mu.Lock()
		defer t.mu.Unlock()
		switch {
		case err == nil:
			job.status.State = "installed"
			t.generation++
			job.status.Received = job.status.Total
		case errors.Is(err, kernels.ErrInstallPublicationUnconfirmed):
			job.status.State = "publication_unconfirmed"
			t.blocked[ref] = struct{}{}
			t.generation++
			job.status.Error = kernels.ErrInstallPublicationUnconfirmed.Error()
		case errors.Is(err, kernels.ErrDurabilityUncertain):
			job.status.State = "published_unconfirmed"
			t.blocked[ref] = struct{}{}
			t.generation++
			job.status.Error = kernelInstallBoundaryError(err).Error()
		case errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) && jobCtx.Err() != nil:
			job.status.State = "cancelled"
		default:
			job.status.State = "failed"
			job.status.Error = kernelInstallBoundaryError(err).Error()
		}
	}()
	return job.status, nil
}
func (a *App) GetKernelInstallStatus(id string) (KernelInstallStatus, error) {
	t := a.tasks
	t.mu.Lock()
	defer t.mu.Unlock()
	j, ok := t.jobs[id]
	if !ok {
		return KernelInstallStatus{}, errors.New("unknown installation")
	}
	return j.status, nil
}
func (a *App) CancelKernelInstall(id string) (KernelInstallStatus, error) {
	t := a.tasks
	t.mu.Lock()
	defer t.mu.Unlock()
	j, ok := t.jobs[id]
	if !ok {
		return KernelInstallStatus{}, errors.New("unknown installation")
	}
	switch j.status.State {
	case "downloading", "installing":
		j.status.State = "cancelling"
		j.cancel()
	}
	return j.status, nil
}

func (a *App) waitKernelTasks(timeout time.Duration) {
	t := a.tasks
	t.mu.Lock()
	jobs := make([]*kernelJob, 0, len(t.jobs))
	for _, j := range t.jobs {
		jobs = append(jobs, j)
	}
	t.mu.Unlock()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for _, j := range jobs {
		select {
		case <-j.done:
		case <-timer.C:
			fmt.Fprintln(os.Stderr, "OpenBrowser preview: shutdown waiting for kernel installation timed out; staged files are not activated")
			return
		}
	}
}
