package main

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

type KernelCacheStats struct {
	Status string              `json:"status"`
	Totals *kernels.CacheStats `json:"totals,omitempty"`
}
type cacheStatsDirectoryProof struct{ parent, root os.FileInfo }

type kernelCacheStatsStore interface {
	CacheStats(context.Context) (kernels.CacheStats, error)
}

// Requires tasks.mu. Never probe cache lock files to infer lock ownership.
func cacheInstallationActive(t *kernelTasks) bool {
	for _, job := range t.jobs {
		switch job.status.State {
		case "downloading", "installing", "cancelling":
			return true
		}
	}
	return false
}

// GetKernelCacheStats is a read-only observation of the already-open fixed
// cache. No caller path/URL, lazy store initialization, cache-file opens,
// integrity rehash, cleanup, or automatic retries. It never blocks downloads
// with the task mutex during directory scanning.
func (a *App) GetKernelCacheStats() KernelCacheStats {
	t := a.tasks
	t.mu.Lock()
	if a.ctx.Err() != nil {
		t.mu.Unlock()
		return KernelCacheStats{Status: "unavailable"}
	}
	if cacheInstallationActive(t) {
		t.mu.Unlock()
		return KernelCacheStats{Status: "busy"}
	}
	store := t.store
	reader, ok := store.(kernelCacheStatsStore)
	generation, cacheGeneration := t.generation, t.cacheGeneration
	root := t.cacheRoot
	t.mu.Unlock()
	if !ok {
		return KernelCacheStats{Status: "unavailable"}
	}
	before, private := cacheStatsRootProof(root)
	if !private {
		return KernelCacheStats{Status: "unavailable"}
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	stats, e := reader.CacheStats(ctx)
	after, private := cacheStatsRootProof(root)
	t.mu.Lock()
	defer t.mu.Unlock()
	if a.ctx.Err() != nil || t.store != store || t.cacheRoot != root {
		return KernelCacheStats{Status: "unavailable"}
	}
	if cacheInstallationActive(t) || t.generation != generation || t.cacheGeneration != cacheGeneration {
		return KernelCacheStats{Status: "busy"}
	}
	if ctx.Err() != nil {
		return KernelCacheStats{Status: "unavailable"}
	}
	if errors.Is(e, kernels.ErrCacheStatsChanged) {
		return KernelCacheStats{Status: "changed"}
	}
	if !private {
		return KernelCacheStats{Status: "unavailable"}
	}
	switch {
	case !os.SameFile(before.parent, after.parent) || !os.SameFile(before.root, after.root):
		return KernelCacheStats{Status: "changed"}
	case errors.Is(e, kernels.ErrCacheStatsLimit):
		return KernelCacheStats{Status: "limit"}
	case e != nil:
		return KernelCacheStats{Status: "unavailable"}
	default:
		return KernelCacheStats{Status: "ready", Totals: &stats}
	}
}
