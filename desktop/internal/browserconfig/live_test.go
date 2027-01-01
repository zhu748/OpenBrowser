package browserconfig

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

// Run only on a disposable Linux host with both exact official archives
// already installed and verified. No browser window, override or profile
// mutation is requested. We check full payload integrity before execution.
func TestLiveIdentityAndHelp(t *testing.T) {
	dir := os.Getenv("OPENBROWSER_CAPABILITY_TEST_STORE")
	if dir == "" {
		t.Skip("requires explicit disposable verified install store")
	}
	if kernels.HostPlatform() != chromiumLinux.Platform {
		t.Skip("no reviewed native artifacts for host")
	}
	cache, e := kernels.NewCache(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	store, e := kernels.NewStore(dir, cache)
	if e != nil {
		t.Fatal(e)
	}
	for _, target := range []Target{chromiumLinux, camoucatLinux} {
		t.Run(string(target.Kernel), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			ref := kernels.InstallRef{Kernel: target.Kernel, SHA256: target.ArchiveSHA256}
			installed, e := store.Inspect(ref)
			if e != nil || FromInstalled(installed) != target {
				t.Fatal("installed identity mismatch", e)
			}
			exe, e := store.CheckedExecutable(ctx, ref)
			if e != nil {
				t.Fatal(e)
			}
			home := t.TempDir()
			run := func(arg string) string {
				subctx, cancel := context.WithTimeout(ctx, 15*time.Second)
				defer cancel()
				c := exec.CommandContext(subctx, exe, arg)
				c.Dir = home
				c.Env = []string{"HOME=" + home, "XDG_CONFIG_HOME=" + filepath.Join(home, "config"), "XDG_CACHE_HOME=" + filepath.Join(home, "cache"), "LANG=C", "PATH=/usr/bin:/bin"}
				out, e := c.CombinedOutput()
				if e != nil {
					t.Fatal(arg, e)
				}
				return strings.TrimSpace(string(out))
			}
			version := run("--version")
			if version != Lookup(target).VersionObserved {
				t.Fatalf("unexpected observed version: %q", version)
			}
			t.Log(version)
			if target.Kernel == kernels.Camoucat {
				help := run("--help")
				profile, noRemote := false, false
				for _, line := range strings.Split(help, "\n") {
					line = strings.TrimSpace(line)
					fields := strings.Fields(line)
					if len(fields) > 0 && (fields[0] == "--profile" || fields[0] == "-profile") {
						profile = true
					}
					if len(fields) > 0 && (fields[0] == "--no-remote" || fields[0] == "-no-remote") {
						noRemote = true
					}
				}
				if !profile || Lookup(target).ManagedProfileDirectory.Evidence != NativeProfileLifecycle {
					t.Fatal("reviewed profile-directory help evidence changed")
				}
				t.Logf("profile-directory option advertised: %v; no-remote option advertised: %v", profile, noRemote)
			}
		})
	}
}
