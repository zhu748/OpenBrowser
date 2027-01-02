//go:build linux && amd64

package integration

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// TestRealDualKernelRebootSimulation verifies how the real supervisor and
// both kernels behave after a simulated OS reboot:
//   - A stale pre-reboot recovery marker (.openbrowser-supervisor.pending)
//     must fail closed with ErrRecoveryRequired rather than guessing a PID.
//   - Once the operator clears the recovery marker, stale pre-reboot lock
//     symlinks (Chromium SingletonLock/SingletonCookie/SingletonSocket) and a
//     stale DevToolsActivePort must not prevent launching into the same
//     profile directory, and the persisted identity, custom UA, and cookies
//     must remain intact under a brand-new Supervisor instance.
//
// This does NOT physically reboot the host OS; it tests the software-level
// post-reboot invariants with real browser binaries.
func TestRealDualKernelRebootSimulation(t *testing.T) {
	for _, k := range gapKernels(t) {
		t.Run(string(k.family), func(t *testing.T) {
			srv, observed := newIdentityServer(t)
			root := t.TempDir()
			profileDir := filepath.Join(root, "reboot-profile")
			if err := os.MkdirAll(profileDir, 0o700); err != nil {
				t.Fatal(err)
			}
			cfg := k.cfg
			cfg.UserAgent = "OpenBrowser-RebootSim/1.0 (" + string(k.family) + ")"
			plan, err := kernelcfg.Plan(&cfg, k.version, filepath.Dir(k.binary), nil)
			if err != nil {
				t.Fatal(err)
			}
			id := strings.Repeat("7", 32)
			if k.family == processes.Firefox {
				id = strings.Repeat("8", 32)
			}
			cookie := processes.Cookie{
				Name:    "reboot_persist",
				Value:   "ok_" + string(k.family),
				Domain:  "example.test",
				Path:    "/",
				Expires: float64(time.Now().Add(72 * time.Hour).Unix()),
			}

			// Boot #1: launch, verify custom UA, write persistent cookie, shut down cleanly.
			sup1, err := processes.New(filepath.Dir(k.binary), root)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
			defer cancel()
			if _, err := sup1.Start(ctx, processes.LaunchSpec{
				ProfileID: id, Family: k.family, Executable: k.binary, DataDir: profileDir,
				Automation: true, OpenBlankPage: true,
				KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
			}); err != nil {
				t.Fatal(err)
			}
			waitDebugPort(t, sup1, id)
			if _, err := sup1.OpenTab(ctx, id, srv.URL+"/"); err != nil {
				t.Fatal(err)
			}
			select {
			case obs := <-observed:
				if obs.HTTPUserAgent != cfg.UserAgent || str(obs.Values["userAgent"]) != cfg.UserAgent {
					t.Fatalf("boot1 UA mismatch: http=%q js=%q want=%q", obs.HTTPUserAgent, obs.Values["userAgent"], cfg.UserAgent)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("boot1 produced no loopback receipt")
			}
			if err := sup1.ImportCookies(ctx, id, []processes.Cookie{cookie}); err != nil {
				t.Fatal(err)
			}
			time.Sleep(1500 * time.Millisecond)
			sctx1, scancel1 := context.WithTimeout(context.Background(), 30*time.Second)
			if err := sup1.Shutdown(sctx1); err != nil {
				scancel1()
				t.Fatal(err)
			}
			scancel1()

			// Simulate stale artifacts surviving a host reboot.
			stalePort := filepath.Join(profileDir, processes.DevToolsActivePortFile)
			if err := os.WriteFile(stalePort, []byte("1\n/devtools/browser/stale\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if k.family == processes.Chromium {
				host, herr := os.Hostname()
				if herr != nil || host == "" {
					host = "localhost"
				}
				for name, target := range map[string]string{
					"SingletonLock":   host + "-999999",
					"SingletonCookie": "1234567890",
					"SingletonSocket": "/tmp/nonexistent-old-boot/SS",
				} {
					p := filepath.Join(profileDir, name)
					_ = os.Remove(p)
					if err := os.Symlink(target, p); err != nil {
						t.Fatal(err)
					}
				}
			}

			// First verify a lingering recovery marker fails closed after reboot.
			marker := filepath.Join(profileDir, ".openbrowser-supervisor.pending")
			if err := os.WriteFile(marker, []byte("stale pre-reboot marker\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			sup2, err := processes.New(filepath.Dir(k.binary), root)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				sctx, c := context.WithTimeout(context.Background(), 30*time.Second)
				defer c()
				_ = sup2.Shutdown(sctx)
			}()
			if _, err := sup2.Start(ctx, processes.LaunchSpec{
				ProfileID: id, Family: k.family, Executable: k.binary, DataDir: profileDir,
				Automation: true, OpenBlankPage: true,
				KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
			}); err == nil || !strings.Contains(err.Error(), "recovery required") {
				t.Fatalf("stale pre-reboot recovery marker must fail closed, got %v", err)
			}
			if err := os.Remove(marker); err != nil {
				t.Fatal(err)
			}

			// Boot #2: fresh supervisor must recover cleanly with stale lock/port files present.
			if _, err := sup2.Start(ctx, processes.LaunchSpec{
				ProfileID: id, Family: k.family, Executable: k.binary, DataDir: profileDir,
				Automation: true, OpenBlankPage: true,
				KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
			}); err != nil {
				t.Fatalf("boot2 failed with stale pre-reboot artifacts: %v", err)
			}
			waitDebugPort(t, sup2, id)
			if _, err := sup2.OpenTab(ctx, id, srv.URL+"/"); err != nil {
				t.Fatal(err)
			}
			select {
			case obs := <-observed:
				if obs.HTTPUserAgent != cfg.UserAgent || str(obs.Values["userAgent"]) != cfg.UserAgent {
					t.Fatalf("boot2 UA drifted: http=%q js=%q want=%q", obs.HTTPUserAgent, obs.Values["userAgent"], cfg.UserAgent)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("boot2 produced no loopback receipt")
			}
			cookies := exportByName(t, sup2, ctx, id)
			if got, ok := cookies[cookie.Name]; !ok || got.Value != cookie.Value {
				t.Fatalf("persistent cookie lost across simulated reboot: got=%+v ok=%v", got, ok)
			}
			t.Logf("%s simulated post-reboot recovery passed: stale artifacts handled, UA=%q and cookie=%s preserved", k.family, cfg.UserAgent, cookie.Name)
		})
	}
}
