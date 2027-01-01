package integration_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

func TestMain(m *testing.M) {
	if processes.RunWatchdogIfRequested() {
		return
	}
	os.Exit(m.Run())
}

// TestLiveInstalledBrowser is deliberately separate from unit/CI-only build
// checks. It installs an official verified browser on an ephemeral runner,
// starts the real executable through the same managed supervisor as the
// preview, observes process liveness, and stops it. No accounts, automation,
// custom identity, arbitrary URL or user profiles are used.
func TestLiveInstalledBrowser(t *testing.T) {
	if os.Getenv("OPENBROWSER_REAL_BROWSER_SMOKE") != "1" {
		t.Skip("opt-in disposable native browser smoke")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()
	catalog := kernels.NewCatalog()
	base := ""
	if runtime.GOOS == "windows" && filepath.IsAbs(os.Getenv("RUNNER_TEMP")) {
		base = os.Getenv("RUNNER_TEMP")
	}
	root, err := os.MkdirTemp(base, "ob-live-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if e := os.RemoveAll(root); e != nil {
			t.Errorf("isolated native test cleanup: %v", e)
		}
	})
	cache, err := kernels.NewCache(filepath.Join(root, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	storeRoot := filepath.Join(root, "kernels")
	store, err := kernels.NewStore(storeRoot, cache)
	if err != nil {
		t.Fatal(err)
	}
	profiles := filepath.Join(root, "profiles")
	if err = os.Mkdir(profiles, 0700); err != nil {
		t.Fatal(err)
	}
	manager, err := processes.NewWithStartupDiagnostics(filepath.Join(storeRoot, "versions"), profiles)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := manager.Shutdown(c); err != nil {
			t.Errorf("shutdown unconfirmed: %v", err)
		}
	})
	for _, target := range []struct {
		kernel kernels.KernelID
		family processes.Family
	}{{kernels.FingerprintChromium, processes.Chromium}, {kernels.Camoucat, processes.Firefox}} {
		target := target
		t.Run(string(target.kernel), func(t *testing.T) {
			if err := processes.CheckBrowserLaunchHost(target.family); err != nil {
				t.Fatalf("native browser host prerequisites not satisfied: %v", err)
			}
			versions, err := catalog.List(ctx, target.kernel, kernels.HostPlatform())
			if err != nil {
				t.Fatal(err)
			}
			var selected *kernels.Version
			for i := range versions {
				if !versions[i].Prerelease {
					selected = &versions[i]
					break
				}
			}
			if selected == nil && os.Getenv("OPENBROWSER_REAL_BROWSER_ALLOW_PRERELEASE") == "1" && len(versions) > 0 {
				selected = &versions[0]
				t.Log("explicit prerelease test only; not a runtime default")
			}
			if selected == nil {
				t.Fatal("no verified compatible release for requested native test")
			}
			installed, err := store.Install(ctx, *selected, nil)
			if err != nil {
				t.Fatal(err)
			}
			exe, err := store.CheckedExecutable(ctx, installed.Ref)
			if err != nil {
				t.Fatal(err)
			}
			data := filepath.Join(profiles, string(target.family))
			if err = os.Mkdir(data, 0700); err != nil {
				t.Fatal(err)
			}
			t.Logf("verified %s %s (%s); starting empty native profile", installed.Ref.Kernel, installed.Tag, installed.Ref.SHA256)
			if runtime.GOOS == "windows" {
				t.Logf("native path UTF-16 lengths: executable=%d, profile=%d", len(utf16.Encode([]rune(exe))), len(utf16.Encode([]rune(data))))
			}
			startCtx, startCancel := context.WithTimeout(ctx, 30*time.Second)
			state, err := manager.Start(startCtx, processes.LaunchSpec{ProfileID: string(target.kernel), Family: target.family, Executable: exe, DataDir: data})
			startCancel()
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				stopCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				if err := manager.Stop(stopCtx, state.ProfileID); err != nil && !errors.Is(err, processes.ErrUnknown) {
					t.Errorf("final stop: %v", err)
				}
			}()
			timer := time.NewTimer(7 * time.Second)
			defer timer.Stop()
			ticker := time.NewTicker(250 * time.Millisecond)
			defer ticker.Stop()
			observe := true
			for observe {
				select {
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				case <-timer.C:
					observe = false
				case <-ticker.C:
					s, ok := manager.Status(state.ProfileID)
					if !ok || s.State != processes.Running {
						t.Fatalf("real browser did not stay running: %+v; startup diagnostics: %s", s, s.StartupDiagnostics.String())
					}
				}
			}
			stopCtx, stopCancel := context.WithTimeout(ctx, 20*time.Second)
			err = manager.Stop(stopCtx, state.ProfileID)
			stopCancel()
			if err != nil {
				t.Fatal(err)
			}
			final, ok := manager.Status(state.ProfileID)
			if !ok || final.State != processes.Exited || final.CleanupUnconfirmed {
				t.Fatalf("native browser cleanup unconfirmed: %+v", final)
			}
			t.Log("native browser process stayed alive for seven seconds and owned-process cleanup confirmed; window content and visual parity are not asserted")
		})
	}
}
