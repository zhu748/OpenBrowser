//go:build darwin && arm64

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

const macosLoopbackPage = `<!doctype html><meta charset=utf-8><title>macos-loopback</title><script>
const v={userAgent:navigator.userAgent,platform:navigator.platform,language:navigator.language,
languages:(navigator.languages||[]).join(','),hardwareConcurrency:navigator.hardwareConcurrency,
screen:screen.width+'x'+screen.height+'@'+devicePixelRatio,
timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,webdriver:navigator.webdriver};
fetch('/receipt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(v)});
</script>`

type macosReceipt struct {
	HTTPUserAgent string
	Values        map[string]any
}

func newMacOSIdentityServer(t *testing.T) (*httptest.Server, <-chan macosReceipt) {
	t.Helper()
	ch := make(chan macosReceipt, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = io.WriteString(w, macosLoopbackPage)
		case http.MethodPost:
			var v map[string]any
			if err := json.NewDecoder(r.Body).Decode(&v); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			select {
			case ch <- macosReceipt{HTTPUserAgent: r.Header.Get("User-Agent"), Values: v}:
			default:
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, ch
}

// TestMacOSCamoucatLive installs the official verified Camoucat macOS arm64
// archive once (unless OPENBROWSER_TEST_MACOS_CAMOUCAT is provided), inspects
// its codesign/Gatekeeper state read-only, and exercises:
//   - kernelcfg.Plan custom UA, timezone, hardwareConcurrency, screen
//   - WebDriver BiDi tabs and cookie round-trip
//   - Fresh Supervisor restart persistence
//   - SIGKILL crash recovery via Darwin kqueue NOTE_EXIT and ESRCH group reap
func TestMacOSCamoucatLive(t *testing.T) {
	if os.Getenv("OPENBROWSER_TEST_MACOS_LIVE") != "1" {
		t.Skip("set OPENBROWSER_TEST_MACOS_LIVE=1 to run native macOS arm64 Camoucat verification")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Minute)
	defer cancel()

	if err := processes.CheckBrowserLaunchHost(processes.Firefox); err != nil {
		t.Fatalf("macOS launch host check failed: %v", err)
	}

	root, err := os.MkdirTemp("", "ob-mac-camoucat-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(root); err != nil {
			t.Errorf("cleanup macOS test root: %v", err)
		}
	})

	exe := os.Getenv("OPENBROWSER_TEST_MACOS_CAMOUCAT")
	kernelTag := os.Getenv("OPENBROWSER_TEST_MACOS_CAMOUCAT_TAG")
	var installedStore *kernels.Store
	var installedRef kernels.InstallRef
	if exe == "" {
		cache, err := kernels.NewCache(filepath.Join(root, "cache"))
		if err != nil {
			t.Fatal(err)
		}
		storeRoot := filepath.Join(root, "kernels")
		store, err := kernels.NewStore(storeRoot, cache)
		if err != nil {
			t.Fatal(err)
		}
		versions, err := kernels.NewCatalog().List(ctx, kernels.Camoucat, kernels.HostPlatform())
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
			t.Fatal("no verified compatible macOS arm64 Camoucat release found")
		}
		inst, err := store.Install(ctx, *selected, nil)
		if err != nil {
			t.Fatal(err)
		}
		exe, err = store.CheckedExecutable(ctx, inst.Ref)
		if err != nil {
			t.Fatal(err)
		}
		installedStore, installedRef, kernelTag = store, inst.Ref, inst.Tag
		t.Logf("verified %s %s (%s) -> %s", inst.Ref.Kernel, inst.Tag, inst.Ref.SHA256, exe)
	}
	if kernelTag == "" {
		kernelTag = "v159.0-beta.54"
	}

	// Read-only signature inspection on the upstream .app bundle (never modifies it).
	appDir := filepath.Clean(filepath.Join(filepath.Dir(exe), "..", ".."))
	if strings.HasSuffix(appDir, ".app") {
		if out, err := exec.CommandContext(ctx, "codesign", "-dv", "--verbose=4", appDir).CombinedOutput(); err != nil {
			t.Logf("upstream codesign inspection exited %v: %s", err, strings.TrimSpace(string(out)))
		} else {
			t.Logf("upstream codesign inspection:\n%s", strings.TrimSpace(string(out)))
		}
		if out, err := exec.CommandContext(ctx, "spctl", "--assess", "--type", "execute", "-vv", appDir).CombinedOutput(); err != nil {
			t.Logf("upstream spctl assessment exited %v: %s", err, strings.TrimSpace(string(out)))
		} else {
			t.Logf("upstream spctl assessment: %s", strings.TrimSpace(string(out)))
		}
	}

	srv, observed := newMacOSIdentityServer(t)
	profiles := filepath.Join(root, "profiles")
	if err := os.Mkdir(profiles, 0o700); err != nil {
		t.Fatal(err)
	}
	profileDir := filepath.Join(profiles, "camoucat-arm64")
	if err := os.Mkdir(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	screen := kernelcfg.Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1050, DevicePixelRatio: 2}
	cfg := kernelcfg.Config{
		Schema:              kernelcfg.Schema,
		Family:              kernelcfg.Firefox,
		Seed:                77,
		Platform:            "macos",
		HardwareConcurrency: 8,
		Language:            "en-US",
		Timezone:            "America/New_York",
		UserAgent:           "OpenBrowser-MacOS-ARM64-Camoucat/1.0",
		Screen:              &screen,
	}
	plan, err := kernelcfg.Plan(&cfg, kernelTag, filepath.Dir(exe), nil)
	if err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("c", 32)
	wantCookie := processes.Cookie{
		Name:    "macos_persist",
		Value:   "arm64_ok",
		Domain:  "example.test",
		Path:    "/",
		Expires: float64(time.Now().Add(72 * time.Hour).Unix()),
	}

	waitPort := func(sup *processes.Supervisor) processes.Status {
		t.Helper()
		deadline := time.Now().Add(45 * time.Second)
		for {
			st, ok := sup.Status(id)
			if ok && st.DebugPort != 0 {
				return st
			}
			if ok && st.State != processes.Running {
				t.Fatalf("Camoucat exited before BiDi port was published: %+v; diag=%s", st, st.StartupDiagnostics.String())
			}
			if time.Now().After(deadline) {
				t.Fatalf("Camoucat BiDi port timed out: %+v; diag=%s", st, st.StartupDiagnostics.String())
			}
			time.Sleep(200 * time.Millisecond)
		}
	}
	checkReceipt := func(label string, obs macosReceipt) {
		t.Helper()
		if obs.HTTPUserAgent != cfg.UserAgent || obs.Values["userAgent"] != cfg.UserAgent {
			t.Fatalf("%s UA mismatch: http=%q js=%v want=%q", label, obs.HTTPUserAgent, obs.Values["userAgent"], cfg.UserAgent)
		}
		if obs.Values["platform"] != "MacIntel" {
			t.Fatalf("%s platform mismatch: got=%v want=MacIntel", label, obs.Values["platform"])
		}
		if obs.Values["timezone"] != cfg.Timezone {
			t.Fatalf("%s timezone mismatch: got=%v want=%q", label, obs.Values["timezone"], cfg.Timezone)
		}
		if got := fmt.Sprintf("%v", obs.Values["hardwareConcurrency"]); got != fmt.Sprint(cfg.HardwareConcurrency) {
			t.Fatalf("%s hardwareConcurrency mismatch: got=%s want=%d", label, got, cfg.HardwareConcurrency)
		}
		if obs.Values["webdriver"] != false {
			t.Fatalf("%s webdriver must be false: got=%v", label, obs.Values["webdriver"])
		}
	}

	// Phase 1: Custom identity, WebDriver BiDi tabs & cookie round-trip.
	sup1, err := processes.NewWithStartupDiagnostics(filepath.Dir(exe), profiles)
	if err != nil {
		t.Fatal(err)
	}
	st1, err := sup1.Start(ctx, processes.LaunchSpec{
		ProfileID: id, Family: processes.Firefox, Executable: exe, DataDir: profileDir,
		Automation: true, OpenBlankPage: true,
		KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitPort(sup1)
	tabs, err := sup1.ListTabs(ctx, id)
	if err != nil || len(tabs) < 1 {
		t.Fatalf("list tabs: %v %+v", err, tabs)
	}
	opened, err := sup1.OpenTab(ctx, id, srv.URL+"/")
	if err != nil || opened.ID == "" {
		t.Fatalf("open tab: %v %+v", err, opened)
	}
	select {
	case obs := <-observed:
		checkReceipt("phase1", obs)
	case <-time.After(30 * time.Second):
		t.Fatal("phase1 produced no loopback receipt")
	}
	if err := sup1.CloseTab(ctx, id, opened.ID); err != nil {
		t.Fatalf("close tab: %v", err)
	}
	if err := sup1.ImportCookies(ctx, id, []processes.Cookie{wantCookie}); err != nil {
		t.Fatalf("import cookie: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)
	sctx1, sc1 := context.WithTimeout(context.Background(), 30*time.Second)
	err = sup1.Shutdown(sctx1)
	sc1()
	if err != nil {
		t.Fatalf("phase1 shutdown unconfirmed: %v", err)
	}
	t.Logf("phase1 passed: pid=%d custom UA, BiDi tabs, cookie imported, clean Darwin shutdown", st1.PID)

	// Phase 2: Fresh Supervisor restart persistence + SIGKILL crash recovery.
	sup2, err := processes.NewWithStartupDiagnostics(filepath.Dir(exe), profiles)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		sctx, sc := context.WithTimeout(context.Background(), 30*time.Second)
		defer sc()
		if err := sup2.Shutdown(sctx); err != nil && !errors.Is(err, processes.ErrUnknown) {
			t.Errorf("final cleanup shutdown: %v", err)
		}
	})
	st2, err := sup2.Start(ctx, processes.LaunchSpec{
		ProfileID: id, Family: processes.Firefox, Executable: exe, DataDir: profileDir,
		Automation: true, OpenBlankPage: true,
		KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
	})
	if err != nil {
		t.Fatalf("phase2 start failed: %v", err)
	}
	waitPort(sup2)
	if _, err := sup2.OpenTab(ctx, id, srv.URL+"/"); err != nil {
		t.Fatalf("phase2 open tab: %v", err)
	}
	select {
	case obs := <-observed:
		checkReceipt("phase2", obs)
	case <-time.After(30 * time.Second):
		t.Fatal("phase2 produced no loopback receipt")
	}
	cookies2, err := sup2.ExportCookies(ctx, id)
	if err != nil {
		t.Fatalf("phase2 export cookies: %v", err)
	}
	found2 := false
	for _, c := range cookies2 {
		if c.Name == wantCookie.Name && c.Value == wantCookie.Value {
			found2 = true
		}
	}
	if !found2 {
		t.Fatalf("persistent cookie lost across fresh supervisor restart: %+v", cookies2)
	}

	// SIGKILL browser leader to exercise observe_darwin.go (kqueue NOTE_EXIT) and reap_darwin.go (ESRCH).
	if err := syscall.Kill(st2.PID, syscall.SIGKILL); err != nil {
		t.Fatalf("SIGKILL pid %d: %v", st2.PID, err)
	}
	deadline := time.Now().Add(30 * time.Second)
	var afterCrash processes.Status
	for {
		st, ok := sup2.Status(id)
		if ok && st.State != processes.Running && st.State != processes.Stopping {
			afterCrash = st
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Darwin supervisor did not detect SIGKILL for pid %d: %+v", st2.PID, st)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if afterCrash.CleanupUnconfirmed {
		t.Fatalf("Darwin cleanup unconfirmed after SIGKILL: %+v", afterCrash)
	}
	t.Logf("phase2 SIGKILL detected cleanly: state=%s exitCode=%d", afterCrash.State, afterCrash.ExitCode)

	// Phase 3: Restart same profile after SIGKILL and confirm identity + cookie.
	if _, err := sup2.Start(ctx, processes.LaunchSpec{
		ProfileID: id, Family: processes.Firefox, Executable: exe, DataDir: profileDir,
		Automation: true, OpenBlankPage: true,
		KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
	}); err != nil {
		t.Fatalf("phase3 restart after SIGKILL failed: %v", err)
	}
	waitPort(sup2)
	if _, err := sup2.OpenTab(ctx, id, srv.URL+"/"); err != nil {
		t.Fatalf("phase3 open tab: %v", err)
	}
	select {
	case obs := <-observed:
		checkReceipt("phase3", obs)
	case <-time.After(30 * time.Second):
		t.Fatal("phase3 produced no loopback receipt")
	}
	cookies3, err := sup2.ExportCookies(ctx, id)
	if err != nil {
		t.Fatalf("phase3 export cookies: %v", err)
	}
	found3 := false
	for _, c := range cookies3 {
		if c.Name == wantCookie.Name && c.Value == wantCookie.Value {
			found3 = true
		}
	}
	if !found3 {
		t.Fatalf("persistent cookie lost after SIGKILL recovery: %+v", cookies3)
	}
	sctx3, sc3 := context.WithTimeout(context.Background(), 30*time.Second)
	err = sup2.Stop(sctx3, id)
	sc3()
	if err != nil {
		t.Fatalf("phase3 stop failed: %v", err)
	}
	if installedStore != nil {
		if _, err := installedStore.Verify(ctx, installedRef); err != nil {
			t.Fatalf("installed kernel tree changed after run: %v", err)
		}
	}
	t.Logf("macOS arm64 Camoucat full live verification passed: %s", kernelTag)
}
