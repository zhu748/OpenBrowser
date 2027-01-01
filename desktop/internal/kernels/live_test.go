package kernels

import (
	"context"
	"os"
	"testing"
	"time"
)

// These opt-in smoke checks contact only the allowlisted upstreams. Set
// OPENBROWSER_LIVE_KERNEL_CACHE to an absolute directory to also verify one
// full Chromium archive (~160 MiB on Linux x86_64); it is never executed.
func TestLiveCatalogAndCache(t *testing.T) {
	if os.Getenv("OPENBROWSER_LIVE_KERNEL_CATALOG") != "1" {
		t.Skip("set OPENBROWSER_LIVE_KERNEL_CATALOG=1 for upstream smoke check")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	c := NewCatalog()
	for _, id := range []KernelID{FingerprintChromium, Camoucat} {
		vs, err := c.List(ctx, id, HostPlatform())
		if err != nil {
			t.Fatal(id, err)
		}
		if len(vs) == 0 {
			t.Logf("%s: no verified compatible asset for %v", id, HostPlatform())
			continue
		}
		t.Logf("%s %v: %d eligible, newest %s (%s, %d bytes)", id, HostPlatform(), len(vs), vs[0].Tag, vs[0].Asset.Name, vs[0].Asset.Size)
		if cacheDir := os.Getenv("OPENBROWSER_LIVE_KERNEL_CACHE"); cacheDir != "" && (id == FingerprintChromium || os.Getenv("OPENBROWSER_LIVE_KERNEL_CAMOUCAT") == "1") {
			cache, e := NewCache(cacheDir)
			if e != nil {
				t.Fatal(e)
			}
			_, e = cache.Fetch(ctx, vs[0], nil)
			if e != nil {
				t.Fatal(e)
			}
			t.Logf("verified complete archive sha256:%s", vs[0].Asset.SHA256)
			if installDir := os.Getenv("OPENBROWSER_LIVE_KERNEL_STORE"); installDir != "" {
				s, e := NewStore(installDir, cache)
				if e != nil {
					t.Fatal(e)
				}
				installed, e := s.Install(ctx, vs[0], nil)
				if e != nil {
					t.Fatal(e)
				}
				bin, e := s.Executable(installed.Ref)
				if e != nil {
					t.Fatal(e)
				}
				t.Logf("installed verified native executable (not run): %s", bin)
			}
		}
	}
}
