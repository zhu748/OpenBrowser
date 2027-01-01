package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

func TestKernelCacheStatsNoImplicitOpenAndRealAggregate(t *testing.T) {
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	if got := a.GetKernelCacheStats(); got.Status != "unavailable" || got.Totals != nil || a.tasks.store != nil || a.tasks.cacheRoot != "" {
		t.Fatal(got)
	}
	root := t.TempDir()
	dir := filepath.Join(root, "kernel-cache")
	c, e := kernels.NewCache(dir)
	if e != nil {
		t.Fatal(e)
	}
	s, e := kernels.NewStore(filepath.Join(root, "kernels"), c)
	if e != nil {
		t.Fatal(e)
	}
	if _, ok := cacheStatsRootProof(dir); !ok {
		t.Skip("fixture directory outside private owner permission policy")
	}
	a.tasks.store = s
	a.tasks.cacheRoot = dir
	if got := a.GetKernelCacheStats(); got.Status != "ready" || got.Totals == nil || *got.Totals != (kernels.CacheStats{}) {
		t.Fatal(got)
	}
	name := strings.Repeat("e", 64) + ".archive"
	if e := os.WriteFile(filepath.Join(dir, name), []byte("synthetic"), 0600); e != nil {
		t.Fatal(e)
	}
	got := a.GetKernelCacheStats()
	if got.Status != "ready" || got.Totals == nil || got.Totals.ArchiveBytes != 9 || got.Totals.ArchiveCount != 1 {
		t.Fatal(got)
	}
	b, e := json.Marshal(got)
	if e != nil || strings.Contains(string(b), name) || strings.Contains(string(b), root) {
		t.Fatal("private raw metadata exposed", e)
	}
}

type cacheStatsTaskFixture struct {
	*installFixture
	startedStats chan struct{}
	finishStats  chan struct{}
	calls        int
	err          error
}

func (f *cacheStatsTaskFixture) CacheStats(ctx context.Context) (kernels.CacheStats, error) {
	f.calls++
	close(f.startedStats)
	select {
	case <-ctx.Done():
		return kernels.CacheStats{}, ctx.Err()
	case <-f.finishStats:
		return kernels.CacheStats{ArchiveCount: 1, ArchiveBytes: 100}, f.err
	}
}

func TestKernelCacheStatsRejectsInstallDuringScanIncludingCancelled(t *testing.T) {
	v := testRelease("v1.0", false)
	a, ins := newTaskApp(v)
	defer a.shutdown(context.Background())
	f := &cacheStatsTaskFixture{installFixture: ins, startedStats: make(chan struct{}), finishStats: make(chan struct{})}
	dir := filepath.Join(t.TempDir(), "kernel-cache")
	if e := os.Mkdir(dir, 0700); e != nil {
		t.Fatal(e)
	}
	if _, ok := cacheStatsRootProof(dir); !ok {
		t.Skip("fixture directory outside private owner permission policy")
	}
	a.tasks.store = f
	a.tasks.cacheRoot = dir
	result := make(chan KernelCacheStats, 1)
	go func() { result <- a.GetKernelCacheStats() }()
	<-f.startedStats
	j, e := a.BeginKernelInstall(string(v.Kernel), v.Tag, v.Asset.SHA256, true)
	if e != nil {
		t.Fatal(e)
	}
	<-ins.started
	if got := a.GetKernelCacheStats(); got.Status != "busy" || got.Totals != nil {
		t.Fatal("active installation not blocked", got)
	}
	if _, e = a.CancelKernelInstall(j.ID); e != nil {
		t.Fatal(e)
	}
	waitStatus(t, a, j.ID, "cancelled")
	close(f.finishStats)
	if got := <-result; got.Status != "busy" || got.Totals != nil || f.calls != 1 {
		t.Fatal("cancelled install not detected by generation", got)
	}
}
func TestKernelCacheStatsStatusIsSanitized(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status string
	}{{errors.New("PRIVATE arbitrary path"), "unavailable"}, {kernels.ErrCacheStatsChanged, "changed"}, {kernels.ErrCacheStatsLimit, "limit"}} {
		t.Run(tc.status, func(t *testing.T) {
			a, ins := newTaskApp()
			defer a.shutdown(context.Background())
			dir := filepath.Join(t.TempDir(), "kernel-cache")
			if e := os.Mkdir(dir, 0700); e != nil {
				t.Fatal(e)
			}
			if _, ok := cacheStatsRootProof(dir); !ok {
				t.Skip("fixture directory outside private owner permission policy")
			}
			f := &cacheStatsTaskFixture{installFixture: ins, startedStats: make(chan struct{}), finishStats: make(chan struct{}), err: tc.err}
			close(f.finishStats)
			a.tasks.store = f
			a.tasks.cacheRoot = dir
			got := a.GetKernelCacheStats()
			b, e := json.Marshal(got)
			if got.Status != tc.status || got.Totals != nil || e != nil || strings.Contains(string(b), "PRIVATE") {
				t.Fatal(got, e)
			}
		})
	}
}

func TestKernelCacheStatsRefusesUnsafeRootNoRepair(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix mode-change fixture; Windows security descriptors tested separately")
	}
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	root := t.TempDir()
	dir := filepath.Join(root, "kernel-cache")
	cache, e := kernels.NewCache(dir)
	if e != nil {
		t.Fatal(e)
	}
	s, e := kernels.NewStore(filepath.Join(root, "kernels"), cache)
	if e != nil {
		t.Fatal(e)
	}
	a.tasks.store = s
	a.tasks.cacheRoot = dir
	if e = os.Chmod(dir, 0777); e != nil {
		t.Fatal(e)
	}
	if got := a.GetKernelCacheStats(); got.Status != "unavailable" || got.Totals != nil {
		t.Fatal(got)
	}
	info, e := os.Stat(dir)
	if e != nil || info.Mode().Perm() != 0777 {
		t.Fatal("read action repaired mode", e)
	}
}
