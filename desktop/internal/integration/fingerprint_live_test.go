//go:build linux && amd64

package integration

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/proxybridge"
)

// Real-kernel identity verification. Both kernels are launched through the
// exact launch plan kernelcfg derives from a stored configuration, against a
// loopback-only page that reports what the page actually observes. The test
// is opt-in: it requires the official binaries on this host.
//
//	OPENBROWSER_TEST_FP_CHROMIUM=/path/to/chrome
//	OPENBROWSER_TEST_FP_CAMOUCAT=/path/to/camoucat
//
// No third-party site is contacted and no sandbox or TLS protection is
// disabled; the kernels run headless with their normal sandbox.

const loopbackPage = `<!doctype html><meta charset=utf-8><title>loopback</title><pre id=out></pre><script>
const v={userAgent:navigator.userAgent,platform:navigator.platform,language:navigator.language,languages:(navigator.languages||[]).join(','),
hardwareConcurrency:navigator.hardwareConcurrency,screen:screen.width+'x'+screen.height+'@'+devicePixelRatio,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
uaData:navigator.userAgentData?JSON.stringify(navigator.userAgentData.brands):null,webdriver:navigator.webdriver,
canvas:(()=>{try{const h=s=>{let x=0;for(const ch of s)x=(x*31+ch.charCodeAt(0))>>>0;return x};const c=document.createElement('canvas');c.width=200;c.height=50;const g=c.getContext('2d');
g.fillStyle='#f60';g.fillRect(10,10,100,30);g.fillStyle='#06f';g.font='16px Arial';g.fillText('OpenBrowser \u2713 \u03c0',15,45);
return h(c.toDataURL())+':'+h(Array.from(g.getImageData(0,0,200,50).data).join(','))}catch(e){return 'err'}})()};
fetch('/receipt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(v)});
</script>`

type loopbackObservation struct {
	HTTPUserAgent  string
	AcceptLanguage string
	Values         map[string]any
}

func newIdentityServer(t *testing.T) (*httptest.Server, <-chan loopbackObservation) {
	t.Helper()
	observed := make(chan loopbackObservation, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			body := loopbackPage
			if r.URL.Path != "/" {
				body = ""
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = io.WriteString(w, body)
		case http.MethodPost:
			var v map[string]any
			if err := json.NewDecoder(r.Body).Decode(&v); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			select {
			case observed <- loopbackObservation{HTTPUserAgent: r.Header.Get("User-Agent"), AcceptLanguage: r.Header.Get("Accept-Language"), Values: v}:
			default:
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, observed
}

// runKernelWithPlan launches the real binary exactly as the supervisor would
// compose it (supervisor-owned args first, then the plan) plus the headless
// switch and the loopback URL, writes the managed prefs for Firefox and
// returns the first page observation. The process group is always cleaned up.
func runKernelWithPlan(t *testing.T, family kernelcfg.Family, binary string, plan kernelcfg.LaunchPlan, dataDir, url string, observed <-chan loopbackObservation) (loopbackObservation, bool, context.CancelFunc) {
	t.Helper()
	base := []string{"--user-data-dir=" + dataDir}
	if family == kernelcfg.Firefox {
		base = []string{"--no-remote", "--profile", dataDir}
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := writePrefsFile(dataDir, plan.Prefs); err != nil {
			t.Fatal(err)
		}
	} else if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	args, err := kernelcfg.MergeArgs(base, plan.Args)
	if err != nil {
		t.Fatal(err)
	}
	if family == kernelcfg.Chromium {
		args = append(args, "--headless=new")
	} else {
		args = append([]string{"-headless"}, args...)
	}
	args = append(args, url)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Env = append(os.Environ(), plan.Env...)
	cmd.Dir = filepath.Dir(binary)
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start %s: %v", binary, err)
	}
	var once sync.Once
	stop := func() { once.Do(func() { cancel(); _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() }) }
	t.Cleanup(stop)
	select {
	case o := <-observed:
		return o, true, stop
	case <-ctx.Done():
		stop()
		return loopbackObservation{}, false, stop
	}
}

func writePrefsFile(dir string, prefs []kernelcfg.Pref) error {
	if len(prefs) == 0 {
		return nil
	}
	var b strings.Builder
	b.WriteString("// managed\n")
	for _, p := range prefs {
		fmt.Fprintf(&b, "user_pref(%q, %s);\n", p.Name, p.Value)
	}
	return os.WriteFile(filepath.Join(dir, "user.js"), []byte(b.String()), 0o600)
}

func str(v any) string {
	s, _ := v.(string)
	return s
}

func num(v any) string {
	switch n := v.(type) {
	case float64:
		return strings.TrimSuffix(fmt.Sprintf("%v", n), ".0")
	case string:
		return n
	}
	return fmt.Sprintf("%v", v)
}

func assertIdentity(t *testing.T, family kernelcfg.Family, cfg kernelcfg.Config, o loopbackObservation, ok bool) {
	t.Helper()
	if !ok {
		t.Fatalf("%s produced no loopback receipt", family)
	}
	v := o.Values
	if family == kernelcfg.Chromium {
		want := map[string]string{"windows": "Win32", "macos": "MacIntel", "linux": "Linux x86_64"}[cfg.Platform]
		if got := str(v["platform"]); got != want {
			t.Errorf("platform: got %q want %q", got, want)
		}
		if !strings.Contains(str(v["userAgent"]), map[string]string{"windows": "Windows NT 10.0", "macos": "Macintosh", "linux": "X11; Linux x86_64"}[cfg.Platform]) {
			t.Errorf("userAgent does not claim %s: %q", cfg.Platform, v["userAgent"])
		}
		if cfg.Brand == "Chrome" && !strings.Contains(str(v["uaData"]), "Google Chrome") {
			t.Errorf("brand not applied: %v", v["uaData"])
		}
		if str(o.HTTPUserAgent) != str(v["userAgent"]) {
			t.Errorf("HTTP UA %q differs from navigator UA %q", o.HTTPUserAgent, v["userAgent"])
		}
		if got := str(v["timezone"]); got != cfg.Timezone {
			t.Errorf("timezone: got %q want %q", got, cfg.Timezone)
		}
		if got := num(v["hardwareConcurrency"]); got != fmt.Sprint(cfg.HardwareConcurrency) {
			t.Errorf("hardwareConcurrency: got %s want %d", got, cfg.HardwareConcurrency)
		}
		if got := str(v["languages"]); !strings.HasPrefix(got, cfg.Language) {
			t.Errorf("languages: got %q want prefix %q", got, cfg.Language)
		}
		if !strings.HasPrefix(o.AcceptLanguage, cfg.Language) {
			t.Errorf("Accept-Language header: %q", o.AcceptLanguage)
		}
		if v["webdriver"] != false {
			t.Errorf("webdriver must be false: %v", v["webdriver"])
		}
		return
	}
	ident := kernelcfg.FirefoxIdentity(cfg, "159.0")
	if str(v["userAgent"]) != strings.Trim(ident["navigator.userAgent"], `"`) || o.HTTPUserAgent != strings.Trim(ident["headers.User-Agent"], `"`) {
		t.Errorf("firefox UA: nav=%q http=%q want %s", v["userAgent"], o.HTTPUserAgent, ident["navigator.userAgent"])
	}
	if str(v["platform"]) != strings.Trim(ident["navigator.platform"], `"`) {
		t.Errorf("firefox platform: %q", v["platform"])
	}
	if got := str(v["timezone"]); got != cfg.Timezone {
		t.Errorf("timezone: got %q want %q", got, cfg.Timezone)
	}
	if got := num(v["hardwareConcurrency"]); got != fmt.Sprint(cfg.HardwareConcurrency) {
		t.Errorf("hardwareConcurrency: got %s want %d", got, cfg.HardwareConcurrency)
	}
	if got := str(v["screen"]); got != fmt.Sprintf("%dx%d@%s", cfg.Screen.Width, cfg.Screen.Height, trimFloat(cfg.Screen.DevicePixelRatio)) {
		t.Errorf("screen: got %q", got)
	}
	// Camoucat pins navigator.languages to the single primary language
	// (its languages array was removed in 156.0-beta.32); the HTTP header
	// still carries the full list. This is kernel behaviour, not patched.
	if got := str(v["languages"]); got != cfg.Language {
		t.Errorf("languages: got %q want %q", got, cfg.Language)
	}
	// Observed on Camoucat 159 with and without an open WebDriver BiDi
	// session: the kernel keeps navigator.webdriver false.
	if v["webdriver"] != false {
		t.Errorf("webdriver must be false: %v", v["webdriver"])
	}
}

func trimFloat(f float64) string {
	s := fmt.Sprintf("%v", f)
	return strings.TrimSuffix(s, ".0")
}

func chromiumIdentity(seed int32, platform, language, timezone string) kernelcfg.Config {
	return kernelcfg.Config{Schema: kernelcfg.Schema, Family: kernelcfg.Chromium, Seed: seed, Platform: platform, Brand: "Chrome", HardwareConcurrency: 8, Language: language, Timezone: timezone, WebRTC: kernelcfg.WebRTCProxyOnly}
}

func firefoxIdentity(seed int32, language, timezone string) kernelcfg.Config {
	s := kernelcfg.Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1050, DevicePixelRatio: 1}
	return kernelcfg.Config{Schema: kernelcfg.Schema, Family: kernelcfg.Firefox, Seed: seed, Platform: kernelcfg.HostPlatform(), HardwareConcurrency: 12, Language: language, Timezone: timezone, Screen: &s}
}

// TestRealKernelIdentityIsAppliedAndStable is the acceptance test for the
// identity pipeline: a stored configuration must be observable from a page,
// identical after a restart, and different when the configuration differs.
func TestRealKernelIdentityIsAppliedAndStable(t *testing.T) {
	chromium, camoucat := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM"), os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT")
	if chromium == "" && camoucat == "" {
		t.Skip("set OPENBROWSER_TEST_FP_CHROMIUM and/or OPENBROWSER_TEST_FP_CAMOUCAT to run")
	}
	srv, observed := newIdentityServer(t)
	if chromium != "" {
		t.Run("chromium", func(t *testing.T) {
			cfg := chromiumIdentity(12345, "windows", "de-DE", "Europe/Berlin")
			plan, err := kernelcfg.Plan(&cfg, "158.0.8127.107", filepath.Dir(chromium), nil)
			if err != nil {
				t.Fatal(err)
			}
			first, okA, _ := runKernelWithPlan(t, kernelcfg.Chromium, chromium, plan, t.TempDir(), srv.URL+"/", observed)
			assertIdentity(t, kernelcfg.Chromium, cfg, first, okA)
			// Same configuration, fresh data directory: the identity must not depend on profile state.
			second, okB, _ := runKernelWithPlan(t, kernelcfg.Chromium, chromium, plan, t.TempDir(), srv.URL+"/", observed)
			assertIdentity(t, kernelcfg.Chromium, cfg, second, okB)
			if num(first.Values["canvas"]) != num(second.Values["canvas"]) {
				t.Errorf("same seed produced different canvas marks: %s vs %s", num(first.Values["canvas"]), num(second.Values["canvas"]))
			}
			// A different seed keeps the explicit identity but changes the noise domain.
			other := chromiumIdentity(999, "windows", "de-DE", "Europe/Berlin")
			otherPlan, _ := kernelcfg.Plan(&other, "158.0.8127.107", filepath.Dir(chromium), nil)
			third, okC, _ := runKernelWithPlan(t, kernelcfg.Chromium, chromium, otherPlan, t.TempDir(), srv.URL+"/", observed)
			assertIdentity(t, kernelcfg.Chromium, other, third, okC)
			if num(first.Values["canvas"]) == num(third.Values["canvas"]) {
				t.Errorf("different seeds produced the same canvas mark %s", num(first.Values["canvas"]))
			}
			// A different platform/language/timezone must be observable.
			mac := chromiumIdentity(7, "macos", "ja-JP", "Asia/Tokyo")
			macPlan, _ := kernelcfg.Plan(&mac, "158.0.8127.107", filepath.Dir(chromium), nil)
			macObs, okM, _ := runKernelWithPlan(t, kernelcfg.Chromium, chromium, macPlan, t.TempDir(), srv.URL+"/", observed)
			assertIdentity(t, kernelcfg.Chromium, mac, macObs, okM)
		})
	}
	if camoucat != "" {
		t.Run("camoucat", func(t *testing.T) {
			cfg := firefoxIdentity(1, "fr-FR", "Europe/Paris")
			plan, err := kernelcfg.Plan(&cfg, "v159.0-beta.54", filepath.Dir(camoucat), nil)
			if err != nil {
				t.Fatal(err)
			}
			first, okA, _ := runKernelWithPlan(t, kernelcfg.Firefox, camoucat, plan, t.TempDir(), srv.URL+"/", observed)
			assertIdentity(t, kernelcfg.Firefox, cfg, first, okA)
			second, okB, _ := runKernelWithPlan(t, kernelcfg.Firefox, camoucat, plan, t.TempDir(), srv.URL+"/", observed)
			assertIdentity(t, kernelcfg.Firefox, cfg, second, okB)
			other := firefoxIdentity(2, "ja-JP", "Asia/Tokyo")
			otherPlan, _ := kernelcfg.Plan(&other, "v159.0-beta.54", filepath.Dir(camoucat), nil)
			otherObs, okO, _ := runKernelWithPlan(t, kernelcfg.Firefox, camoucat, otherPlan, t.TempDir(), srv.URL+"/", observed)
			assertIdentity(t, kernelcfg.Firefox, other, otherObs, okO)
		})
	}
}

// TestRealKernelProxyIsApplied proves the launch plan's proxy reaches the
// kernel: with a proxy pointing at a closed loopback port and loopback not
// bypassed, the loopback page must never load; the identical configuration
// without a proxy must load. No external host is contacted.
func TestRealKernelProxyIsApplied(t *testing.T) {
	chromium, camoucat := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM"), os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT")
	if chromium == "" && camoucat == "" {
		t.Skip("set OPENBROWSER_TEST_FP_CHROMIUM and/or OPENBROWSER_TEST_FP_CAMOUCAT to run")
	}
	dead := &kernelcfg.Proxy{Scheme: "http", Host: "127.0.0.1", Port: 1}
	// Each launch gets its own loopback server so a blocked earlier launch can
	// never consume a later receipt. The kernel is stopped on timeout.
	reach := func(t *testing.T, family kernelcfg.Family, binary, version string, cfg kernelcfg.Config, proxy *kernelcfg.Proxy) bool {
		plan, err := kernelcfg.Plan(&cfg, version, filepath.Dir(binary), proxy)
		if err != nil {
			t.Fatal(err)
		}
		srv, observed := newIdentityServer(t)
		type result struct {
			o  loopbackObservation
			ok bool
		}
		out := make(chan result, 1)
		go func() {
			o, ok, stop := runKernelWithPlan(t, family, binary, plan, t.TempDir(), srv.URL+"/", observed)
			stop()
			out <- result{o, ok}
		}()
		select {
		case r := <-out:
			return r.ok
		case <-time.After(15 * time.Second):
			return false
		}
	}
	if chromium != "" {
		t.Run("chromium", func(t *testing.T) {
			cfg := chromiumIdentity(3, "linux", "en-US", "UTC")
			if reach(t, kernelcfg.Chromium, chromium, "158.0.8127.107", cfg, dead) {
				t.Fatal("page loaded through a dead proxy; --proxy-server was not applied")
			}
			if !reach(t, kernelcfg.Chromium, chromium, "158.0.8127.107", cfg, nil) {
				t.Fatal("page did not load without a proxy")
			}
		})
	}
	if camoucat != "" {
		t.Run("camoucat", func(t *testing.T) {
			cfg := firefoxIdentity(3, "en-US", "UTC")
			if reach(t, kernelcfg.Firefox, camoucat, "v159.0-beta.54", cfg, dead) {
				t.Fatal("page loaded through a dead proxy; network.proxy prefs were not applied")
			}
			if !reach(t, kernelcfg.Firefox, camoucat, "v159.0-beta.54", cfg, nil) {
				t.Fatal("page did not load without a proxy")
			}
		})
	}
}

// authenticatedUpstream is a minimal HTTP CONNECT proxy that requires Basic
// credentials and records whether it saw them.
type authenticatedUpstream struct {
	lis     net.Listener
	allowed string
	hits    atomic.Int32
	denied  atomic.Int32
}

func startAuthenticatedUpstream(t *testing.T, user, pass string) *authenticatedUpstream {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	u := &authenticatedUpstream{lis: l, allowed: "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				req, err := http.ReadRequest(bufio.NewReader(c))
				if err != nil || req.Method != http.MethodConnect {
					return
				}
				if req.Header.Get("Proxy-Authorization") != u.allowed {
					u.denied.Add(1)
					_, _ = io.WriteString(c, "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
					return
				}
				u.hits.Add(1)
				up, err := net.Dial("tcp", req.Host)
				if err != nil {
					_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
					return
				}
				_, _ = io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\n")
				go func() { _, _ = io.Copy(up, c); up.Close() }()
				_, _ = io.Copy(c, up)
			}(c)
		}
	}()
	t.Cleanup(func() { _ = l.Close() })
	return u
}

// TestRealKernelAuthenticatedProxyBridge drives a real kernel through the
// backend's loopback bridge to an upstream proxy that demands credentials.
// Correct credentials must carry the page; wrong ones must not. Credentials
// never appear in the kernel's command line or preferences.
func TestRealKernelAuthenticatedProxyBridge(t *testing.T) {
	chromium, camoucat := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM"), os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT")
	if chromium == "" && camoucat == "" {
		t.Skip("set OPENBROWSER_TEST_FP_CHROMIUM and/or OPENBROWSER_TEST_FP_CAMOUCAT to run")
	}
	srv, observed := newIdentityServer(t)
	up := startAuthenticatedUpstream(t, "alice", "s3cret")
	_, portS, _ := net.SplitHostPort(up.lis.Addr().String())
	port, _ := strconv.Atoi(portS)
	run := func(t *testing.T, family kernelcfg.Family, binary, version string, user, pass string) bool {
		bridge, err := proxybridge.Start(proxybridge.Upstream{Scheme: "http", Host: "127.0.0.1", Port: port, Username: user, Password: pass})
		if err != nil {
			t.Fatal(err)
		}
		defer bridge.Close()
		addr := bridge.Addr()
		_, p, _ := net.SplitHostPort(addr)
		n, _ := strconv.Atoi(p)
		cfg := chromiumIdentity(11, "linux", "en-US", "UTC")
		if family == kernelcfg.Firefox {
			cfg = firefoxIdentity(11, "en-US", "UTC")
		}
		plan, err := kernelcfg.Plan(&cfg, version, filepath.Dir(binary), &kernelcfg.Proxy{Scheme: "http", Host: "127.0.0.1", Port: n})
		if err != nil {
			t.Fatal(err)
		}
		for _, a := range plan.Args {
			if strings.Contains(a, "alice") || strings.Contains(a, "s3cret") {
				t.Fatalf("credential leaked into kernel args: %s", a)
			}
		}
		done := make(chan bool, 1)
		go func() {
			_, ok, stop := runKernelWithPlan(t, family, binary, plan, t.TempDir(), srv.URL+"/", observed)
			stop()
			done <- ok
		}()
		select {
		case ok := <-done:
			return ok
		case <-time.After(20 * time.Second):
			return false
		}
	}
	if chromium != "" {
		t.Run("chromium", func(t *testing.T) {
			if !run(t, kernelcfg.Chromium, chromium, "158.0.8127.107", "alice", "s3cret") {
				t.Fatal("page did not load through the authenticated bridge")
			}
			if run(t, kernelcfg.Chromium, chromium, "158.0.8127.107", "alice", "wrong") {
				t.Fatal("page loaded with wrong upstream credentials")
			}
		})
	}
	if camoucat != "" {
		t.Run("camoucat", func(t *testing.T) {
			if !run(t, kernelcfg.Firefox, camoucat, "v159.0-beta.54", "alice", "s3cret") {
				t.Fatal("page did not load through the authenticated bridge")
			}
			if run(t, kernelcfg.Firefox, camoucat, "v159.0-beta.54", "alice", "wrong") {
				t.Fatal("page loaded with wrong upstream credentials")
			}
		})
	}
	if up.hits.Load() == 0 || up.denied.Load() == 0 {
		t.Fatalf("upstream saw hits=%d denied=%d", up.hits.Load(), up.denied.Load())
	}
}

// TestRealKernelDevToolsTabs drives the real supervisor and Fingerprint
// Chromium: the port published in DevToolsActivePort must be observed, the
// loopback page must be listed, a new tab must open and close.
func TestRealKernelDevToolsTabs(t *testing.T) {
	chromium := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM")
	if chromium == "" {
		t.Skip("set OPENBROWSER_TEST_FP_CHROMIUM to run")
	}
	srv, _ := newIdentityServer(t)
	dataRoot := t.TempDir()
	sup, err := processes.New(filepath.Dir(chromium), dataRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		_ = sup.Shutdown(sctx)
	}()
	dir := filepath.Join(dataRoot, "profile-a")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := chromiumIdentity(21, "linux", "en-US", "UTC")
	plan, err := kernelcfg.Plan(&cfg, "158.0.8127.107", filepath.Dir(chromium), nil)
	if err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("a", 32)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	// The page to open is passed as a kernel plan argument so the browser
	// navigates to it on startup.
	plan.Args = append(plan.Args, srv.URL+"/")
	if _, err := sup.Start(ctx, processes.LaunchSpec{ProfileID: id, Family: processes.Chromium, Executable: chromium, DataDir: dir, Automation: true, KernelArgs: plan.Args}); err != nil {
		t.Fatal(err)
	}
	defer func() {
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		_ = sup.Stop(sctx, id)
	}()
	// Wait for the published port.
	deadline := time.Now().Add(30 * time.Second)
	for {
		st, ok := sup.Status(id)
		if ok && st.DebugPort != 0 {
			break
		}
		if time.Now().After(deadline) {
			entries, _ := os.ReadDir(dir)
			names := make([]string, 0, len(entries))
			for _, e := range entries {
				names = append(names, e.Name())
			}
			t.Fatalf("debug port not observed: %+v\n dir=%s entries=%v", st, dir, names)
		}
		time.Sleep(200 * time.Millisecond)
	}
	var tabs []processes.Tab
	for time.Now().Before(deadline) {
		tabs, err = sup.ListTabs(ctx, id)
		if err == nil && len(tabs) >= 1 {
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if err != nil || len(tabs) < 1 {
		t.Fatalf("no tabs listed: %v %v", err, tabs)
	}
	found := false
	for _, tb := range tabs {
		if strings.HasPrefix(tb.URL, srv.URL) {
			found = true
		}
	}
	if !found {
		t.Fatalf("loopback page not among tabs: %+v", tabs)
	}
	opened, err := sup.OpenTab(ctx, id, srv.URL+"/second")
	if err != nil || opened.ID == "" {
		t.Fatalf("open tab: %v %+v", err, opened)
	}
	if err := sup.CloseTab(ctx, id, opened.ID); err != nil {
		t.Fatalf("close tab: %v", err)
	}
	if _, err := sup.OpenTab(ctx, id, "file:///etc/passwd"); err == nil {
		t.Fatal("non-http URL accepted")
	}
}

// TestRealKernelCookiesRoundTrip writes cookies into a running Fingerprint
// Chromium profile through the DevTools protocol, reads them back, and
// verifies a malformed set is rejected as a whole.
func TestRealKernelCookiesRoundTrip(t *testing.T) {
	chromium := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM")
	if chromium == "" {
		t.Skip("set OPENBROWSER_TEST_FP_CHROMIUM to run")
	}
	dataRoot := t.TempDir()
	sup, err := processes.NewWithStartupDiagnostics(filepath.Dir(chromium), dataRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		_ = sup.Shutdown(ctx)
	}()
	dir := filepath.Join(dataRoot, "cookies")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("b", 32)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	if _, err := sup.Start(ctx, processes.LaunchSpec{ProfileID: id, Family: processes.Chromium, Executable: chromium, DataDir: dir, Automation: true, OpenBlankPage: true}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		if st, ok := sup.Status(id); ok && st.DebugPort != 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("debug port not observed")
		}
		time.Sleep(200 * time.Millisecond)
	}
	want := []processes.Cookie{
		{Name: "session", Value: "s1", Domain: "example.test", Path: "/", HTTPOnly: true, Secure: true, SameSite: "Lax"},
		{Name: "persistent", Value: "p1", Domain: ".example.test", Path: "/app", Expires: float64(time.Now().Add(72 * time.Hour).Unix())},
	}
	if err := sup.ImportCookies(ctx, id, want); err != nil {
		t.Fatal(err)
	}
	got, err := sup.ExportCookies(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]processes.Cookie{}
	for _, k := range got {
		byName[k.Name] = k
	}
	for _, w := range want {
		g, ok := byName[w.Name]
		if !ok || g.Value != w.Value || g.Domain != w.Domain || g.Path != w.Path || g.HTTPOnly != w.HTTPOnly || g.Secure != w.Secure {
			t.Fatalf("cookie %s not round-tripped: %+v", w.Name, g)
		}
	}
	bad := append(append([]processes.Cookie{}, want...), processes.Cookie{Name: "", Domain: "x.test", Value: "v"})
	if err := sup.ImportCookies(ctx, id, bad); err == nil {
		t.Fatal("malformed cookie set accepted")
	}
	if err := sup.ImportCookies(ctx, "0123456789abcdef0123456789abcdef", want); err == nil {
		t.Fatal("import into a profile without an endpoint accepted")
	}
}
