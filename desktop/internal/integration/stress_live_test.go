//go:build linux && amd64

package integration

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// Real-kernel lifecycle stress: repeated start/stop cycles and concurrent
// profiles through the real supervisor. Opt-in:
//
//	OPENBROWSER_TEST_FP_STRESS=1 OPENBROWSER_TEST_FP_CHROMIUM=... OPENBROWSER_TEST_FP_CAMOUCAT=...
//
// Each cycle must reach Running, then stop cleanly with no leftover process.
// Nothing contacts anything but the loopback page.

type stressKernel struct {
	family  processes.Family
	binary  string
	version string
	cfg     kernelcfg.Config
}

func stressKernels(t *testing.T) []stressKernel {
	if os.Getenv("OPENBROWSER_TEST_FP_STRESS") != "1" {
		t.Skip("set OPENBROWSER_TEST_FP_STRESS=1 to run")
	}
	var out []stressKernel
	if c := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM"); c != "" {
		out = append(out, stressKernel{processes.Chromium, c, "158.0.8127.107", chromiumIdentity(31, "linux", "en-US", "UTC")})
	}
	if c := os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT"); c != "" {
		out = append(out, stressKernel{processes.Firefox, c, "v159.0-beta.54", firefoxIdentity(31, "en-US", "UTC")})
	}
	if len(out) == 0 {
		t.Skip("no kernel binaries configured")
	}
	return out
}

type stressRun struct {
	sup     *processes.Supervisor
	root    string
	kernel  stressKernel
	plan    kernelcfg.LaunchPlan
	nextDir int
}

func newStressRun(t *testing.T, k stressKernel) *stressRun {
	root := t.TempDir()
	sup, err := processes.NewWithStartupDiagnostics(filepath.Dir(k.binary), root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = sup.Shutdown(ctx)
	})
	plan, err := kernelcfg.Plan(&k.cfg, k.version, filepath.Dir(k.binary), nil)
	if err != nil {
		t.Fatal(err)
	}
	return &stressRun{sup: sup, root: root, kernel: k, plan: plan}
}

func (r *stressRun) start(t *testing.T, ctx context.Context, id string) (processes.Status, error) {
	r.nextDir++
	dir := filepath.Join(r.root, fmt.Sprintf("p-%s-%d", id[:8], r.nextDir))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return processes.Status{}, err
	}
	plan := r.plan
	plan.Args = append(append([]string{}, r.plan.Args...), "about:blank")
	if r.kernel.family == processes.Firefox {
		plan.Args = plan.Args[:len(plan.Args)-1]
	}
	return r.sup.Start(ctx, processes.LaunchSpec{ProfileID: id, Family: r.kernel.family, Executable: r.kernel.binary, DataDir: dir, Automation: r.kernel.family == processes.Chromium,
		KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs, OpenBlankPage: r.kernel.family == processes.Firefox})
}

func waitState(t *testing.T, sup *processes.Supervisor, id string, want processes.State, timeout time.Duration) processes.Status {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		st, ok := sup.Status(id)
		if ok && st.State == want {
			return st
		}
		if ok && (st.State == processes.Failed || st.State == processes.Exited) {
			t.Fatalf("profile %s reached %s before %s: %+v", id, st.State, want, st)
		}
		if time.Now().After(deadline) {
			t.Fatalf("profile %s never reached %s: %+v", id[:8], want, st)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestRealKernelFiftyStartStop runs fifty consecutive start/stop cycles.
func TestRealKernelFiftyStartStop(t *testing.T) {
	for _, k := range stressKernels(t) {
		t.Run(string(k.family), func(t *testing.T) {
			r := newStressRun(t, k)
			// Profile IDs are 32 hex characters.
			var id string
			if k.family == processes.Firefox {
				id = strings.Repeat("f", 32)
			} else {
				id = strings.Repeat("c", 32)
			}
			var total time.Duration
			failures := 0
			for i := 0; i < 50; i++ {
				ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
				start := time.Now()
				_, err := r.start(t, ctx, id)
				if err != nil {
					cancel()
					failures++
					t.Errorf("cycle %d start: %v", i+1, err)
					continue
				}
				waitState(t, r.sup, id, processes.Running, 30*time.Second)
				// Observe the process alive for a moment before stopping.
				time.Sleep(150 * time.Millisecond)
				sctx, scancel := context.WithTimeout(context.Background(), 30*time.Second)
				if err := r.sup.Stop(sctx, id); err != nil {
					failures++
					t.Errorf("cycle %d stop: %v", i+1, err)
				}
				scancel()
				st := waitState(t, r.sup, id, processes.Exited, 30*time.Second)
				if st.CleanupUnconfirmed {
					failures++
					t.Errorf("cycle %d cleanup unconfirmed", i+1)
				}
				total += time.Since(start)
				cancel()
			}
			t.Logf("%s: 50 cycles, failures=%d, avg=%.2fs per cycle", k.family, failures, total.Seconds()/50)
			if failures > 0 {
				t.Fatalf("%s had %d failures in 50 cycles", k.family, failures)
			}
		})
	}
}

// TestRealKernelConcurrentProfiles runs 5 then 10 profiles at once, stops one
// and checks the others keep running.
func TestRealKernelConcurrentProfiles(t *testing.T) {
	for _, k := range stressKernels(t) {
		t.Run(string(k.family), func(t *testing.T) {
			levels := []int{5, 10}
			if k.family == processes.Chromium {
				levels = append(levels, 20)
			}
			for _, n := range levels {
				func() {
					r := newStressRun(t, k)
					ids := make([]string, 0, n)
					refused := 0
					ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
					defer cancel()
					for i := 0; i < n; i++ {
						id := fmt.Sprintf("%032x", i+1)
						// Hosts with a small thread table refuse the excess up
						// front instead of letting the kernel crash later.
						if _, err := r.start(t, ctx, id); err != nil {
							if errors.Is(err, processes.ErrHostResources) {
								refused++
								continue
							}
							t.Fatalf("n=%d start %d: %v", n, i+1, err)
						}
						ids = append(ids, id)
					}
					if refused > 0 {
						t.Logf("%s n=%d: %d launches refused for host resources", k.family, n, refused)
					}
					if len(ids) < 2 {
						t.Fatalf("n=%d: host admitted fewer than two profiles", n)
					}
					alive := 0
					for _, id := range ids {
						waitState(t, r.sup, id, processes.Running, 60*time.Second)
						alive++
					}
					t.Logf("%s n=%d: %d profiles running concurrently (%d requested)", k.family, n, alive, n)
					// Hold: every profile must still be running after a few seconds.
					time.Sleep(3 * time.Second)
					for _, id := range ids {
						if st, ok := r.sup.Status(id); !ok || st.State != processes.Running {
							t.Fatalf("n=%d: profile did not stay running: %+v", n, st)
						}
					}
					t.Logf("%s n=%d: all profiles still running after 3s hold", k.family, n)
					// Stop the first; the others must remain running.
					sctx, scancel := context.WithTimeout(context.Background(), 30*time.Second)
					if err := r.sup.Stop(sctx, ids[0]); err != nil {
						t.Fatal(err)
					}
					scancel()
					waitState(t, r.sup, ids[0], processes.Exited, 30*time.Second)
					for _, id := range ids[1:] {
						if st, ok := r.sup.Status(id); !ok || st.State != processes.Running {
							t.Fatalf("n=%d: profile stopped unexpectedly after stopping another: %+v", n, st)
						}
					}
					for _, id := range ids[1:] {
						sctx, scancel := context.WithTimeout(context.Background(), 30*time.Second)
						if err := r.sup.Stop(sctx, id); err != nil {
							t.Errorf("n=%d stop: %v", n, err)
						}
						scancel()
						waitState(t, r.sup, id, processes.Exited, 30*time.Second)
					}
				}()
			}
		})
	}
}
