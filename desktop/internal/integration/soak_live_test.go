//go:build linux || windows || darwin

package integration

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// TestRealKernelSoak keeps a fixed set of real browsers running for a
// configured duration and verifies liveness periodically. It is the harness
// for the 8/24-hour acceptance runs:
//
//	OPENBROWSER_TEST_FP_SOAK=20m  (duration; default 10m)
//
// Sizing follows the host thread budget: launches refused for resources are
// not failures. Every check must find every admitted profile still Running;
// a restart after a crash is NOT performed, so a crash is always reported.
func TestRealKernelSoak(t *testing.T) {
	if os.Getenv("OPENBROWSER_TEST_FP_STRESS") != "1" {
		t.Skip("set OPENBROWSER_TEST_FP_STRESS=1 to run")
	}
	duration := 10 * time.Minute
	if d := os.Getenv("OPENBROWSER_TEST_FP_SOAK"); d != "" {
		if v, err := time.ParseDuration(d); err == nil {
			duration = v
		}
	}
	kernels := stressKernels(t)
	if len(kernels) == 0 {
		t.Skip("no kernel binaries configured")
	}
	ctx, cancel := context.WithTimeout(context.Background(), duration+5*time.Minute)
	defer cancel()
	type live struct {
		sup *processes.Supervisor
		ids []string
	}
	var all []live
	for _, k := range kernels {
		r := newStressRun(t, k)
		ids := []string{}
		for i := 0; i < 2; i++ {
			id := fmt.Sprintf("%032x", i+1)
			if k.family == processes.Firefox {
				id = fmt.Sprintf("f%031x", i+1)
			}
			if _, err := r.start(t, ctx, id); err != nil {
				t.Logf("%s: launch %d refused: %v", k.family, i+1, err)
				continue
			}
			ids = append(ids, id)
		}
		for _, id := range ids {
			waitState(t, r.sup, id, processes.Running, 60*time.Second)
		}
		t.Logf("%s: %d profiles admitted for a %s soak", k.family, len(ids), duration)
		all = append(all, live{r.sup, ids})
	}
	start := time.Now()
	checks := 0
	for time.Since(start) < duration {
		time.Sleep(30 * time.Second)
		checks++
		for _, l := range all {
			for _, id := range l.ids {
				st, ok := l.sup.Status(id)
				if !ok || st.State != processes.Running {
					t.Fatalf("soak check %d (%s): profile %s left Running: %+v", checks, time.Since(start).Round(time.Second), id[:4], st)
				}
			}
		}
		var mem runtime.MemStats
		runtime.ReadMemStats(&mem)
		if checks%4 == 0 {
			t.Logf("soak %s: %d profiles alive, host heap %d MiB", time.Since(start).Round(time.Second), len(all[0].ids)+len(all[len(all)-1].ids), mem.HeapAlloc>>20)
		}
	}
	for _, l := range all {
		for _, id := range l.ids {
			sctx, c := context.WithTimeout(context.Background(), 30*time.Second)
			if err := l.sup.Stop(sctx, id); err != nil {
				t.Errorf("stop %s: %v", id[:4], err)
			}
			c()
			waitState(t, l.sup, id, processes.Exited, 30*time.Second)
		}
	}
	t.Logf("soak complete: %d liveness checks over %s", checks, time.Since(start).Round(time.Second))
	_ = filepath.Separator
}
