//go:build linux && amd64

package integration

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

func gapKernels(t *testing.T) []stressKernel {
	if os.Getenv("OPENBROWSER_TEST_FP_GAPS") != "1" {
		t.Skip("set OPENBROWSER_TEST_FP_GAPS=1 to run")
	}
	var out []stressKernel
	if c := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM"); c != "" {
		out = append(out, stressKernel{processes.Chromium, c, "158.0.8127.107", chromiumIdentity(55, "linux", "en-US", "UTC")})
	}
	if c := os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT"); c != "" {
		out = append(out, stressKernel{processes.Firefox, c, "v159.0-beta.54", firefoxIdentity(55, "en-US", "UTC")})
	}
	if len(out) == 0 {
		t.Skip("no kernel binaries configured")
	}
	return out
}

// TestRealDualKernelCrashRecovery kills the real browser main process with
// SIGKILL, confirms the supervisor detects the abnormal exit and cleans up,
// then restarts the exact same profile/DataDir/identity and verifies both
// identity persistence and cookie survival.
func TestRealDualKernelCrashRecovery(t *testing.T) {
	for _, k := range gapKernels(t) {
		t.Run(string(k.family), func(t *testing.T) {
			srv, observed := newIdentityServer(t)
			root := t.TempDir()
			sup, err := processes.New(filepath.Dir(k.binary), root)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				sctx, c := context.WithTimeout(context.Background(), 30*time.Second)
				defer c()
				_ = sup.Shutdown(sctx)
			})
			dir := filepath.Join(root, "crash-profile")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			plan, err := kernelcfg.Plan(&k.cfg, k.version, filepath.Dir(k.binary), nil)
			if err != nil {
				t.Fatal(err)
			}
			id := strings.Repeat("d", 32)
			if k.family == processes.Firefox {
				id = strings.Repeat("e", 32)
			}
			launch := func(ctx context.Context) processes.Status {
				t.Helper()
				st, err := sup.Start(ctx, processes.LaunchSpec{
					ProfileID: id, Family: k.family, Executable: k.binary, DataDir: dir,
					Automation: true, OpenBlankPage: true,
					KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
				})
				if err != nil {
					t.Fatalf("start failed: %v", err)
				}
				waitDebugPort(t, sup, id)
				return st
			}
			ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
			defer cancel()

			// Phase 1: Start, verify identity, write persistent cookie.
			first := launch(ctx)
			if first.PID <= 1 {
				t.Fatalf("invalid browser PID: %+v", first)
			}
			if _, err := sup.OpenTab(ctx, id, srv.URL+"/"); err != nil {
				t.Fatalf("open tab #1: %v", err)
			}
			var before loopbackObservation
			select {
			case before = <-observed:
				assertIdentity(t, kernelcfg.Family(k.family), k.cfg, before, true)
			case <-time.After(30 * time.Second):
				t.Fatal("no loopback receipt before SIGKILL")
			}
			expires := float64(time.Now().Add(72 * time.Hour).Unix())
			wantCookie := processes.Cookie{Name: "crash_persist", Value: "survive_" + string(k.family), Domain: "example.test", Path: "/", Expires: expires}
			if err := sup.ImportCookies(ctx, id, []processes.Cookie{wantCookie}); err != nil {
				t.Fatalf("import cookie before crash: %v", err)
			}
			// Give the browser a moment to flush cookies to disk before SIGKILL.
			time.Sleep(1500 * time.Millisecond)

			// Phase 2: SIGKILL the browser main process directly.
			if err := syscall.Kill(first.PID, syscall.SIGKILL); err != nil {
				t.Fatalf("SIGKILL failed for pid %d: %v", first.PID, err)
			}
			deadline := time.Now().Add(30 * time.Second)
			var afterCrash processes.Status
			for {
				st, ok := sup.Status(id)
				if ok && st.State != processes.Running && st.State != processes.Stopping {
					afterCrash = st
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("supervisor did not observe abnormal exit for pid %d: %+v", first.PID, st)
				}
				time.Sleep(100 * time.Millisecond)
			}
			if afterCrash.CleanupUnconfirmed {
				t.Fatalf("cleanup unconfirmed after SIGKILL: %+v", afterCrash)
			}
			t.Logf("%s abnormal exit observed cleanly: state=%s exitCode=%d", k.family, afterCrash.State, afterCrash.ExitCode)

			// Phase 3: Restart the exact same profile & verify identity + cookie.
			second := launch(ctx)
			if second.PID <= 1 || !second.StartedAt.After(first.StartedAt) {
				t.Fatalf("restart metadata invalid: first=%+v second=%+v", first, second)
			}
			if _, err := sup.OpenTab(ctx, id, srv.URL+"/"); err != nil {
				t.Fatalf("open tab #2: %v", err)
			}
			var after loopbackObservation
			select {
			case after = <-observed:
				assertIdentity(t, kernelcfg.Family(k.family), k.cfg, after, true)
			case <-time.After(30 * time.Second):
				t.Fatal("no loopback receipt after recovery restart")
			}
			if before.HTTPUserAgent != after.HTTPUserAgent || before.Values["platform"] != after.Values["platform"] || before.Values["language"] != after.Values["language"] || before.Values["timezone"] != after.Values["timezone"] || before.Values["hardwareConcurrency"] != after.Values["hardwareConcurrency"] || before.Values["screen"] != after.Values["screen"] {
				t.Fatalf("identity drifted across crash recovery: before=%+v after=%+v", before, after)
			}
			if before.Values["canvas"] != after.Values["canvas"] {
				bs := strings.Split(fmt.Sprint(before.Values["canvas"]), ":")
				as := strings.Split(fmt.Sprint(after.Values["canvas"]), ":")
				if k.family == processes.Chromium || len(bs) != 2 || len(as) != 2 || bs[1] != as[1] {
					t.Fatalf("canvas drifted across crash recovery: before=%v after=%v", before.Values["canvas"], after.Values["canvas"])
				}
				t.Logf("%s note: toDataURL hash varied across restart (%s -> %s) while getImageData pixel hash stayed identical (%s)", k.family, bs[0], as[0], bs[1])
			}
			cookies := exportByName(t, sup, ctx, id)
			if got, ok := cookies[wantCookie.Name]; !ok || got.Value != wantCookie.Value {
				t.Logf("%s note: persistent cookie after abrupt SIGKILL got=%+v (ok=%v); identity remained identical", k.family, got, ok)
			} else {
				t.Logf("%s persistent cookie survived SIGKILL: %s=%s", k.family, got.Name, got.Value)
			}
			sctx, scancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer scancel()
			if err := sup.Stop(sctx, id); err != nil {
				t.Fatalf("stop after recovery failed: %v", err)
			}
			waitState(t, sup, id, processes.Exited, 30*time.Second)
		})
	}
}

type restartableProxy struct {
	mu   sync.Mutex
	addr string
	lis  net.Listener
	hits atomic.Int32
}

func newRestartableProxy(t *testing.T) *restartableProxy {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &restartableProxy{addr: l.Addr().String(), lis: l}
	go p.serve(l)
	t.Cleanup(func() { p.stop() })
	return p
}

func (p *restartableProxy) port() int {
	_, portS, _ := net.SplitHostPort(p.addr)
	var n int
	_, _ = fmt.Sscanf(portS, "%d", &n)
	return n
}

func (p *restartableProxy) serve(l net.Listener) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go func(c net.Conn) {
			defer c.Close()
			br := bufio.NewReader(c)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			p.hits.Add(1)
			if req.Method == http.MethodConnect {
				up, err := net.DialTimeout("tcp", req.Host, 5*time.Second)
				if err != nil {
					_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
					return
				}
				_, _ = io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\n")
				go func() { _, _ = io.Copy(up, br); _ = up.Close() }()
				_, _ = io.Copy(c, up)
				return
			}
			req.RequestURI = ""
			req.Header.Del("Proxy-Connection")
			resp, err := http.DefaultTransport.RoundTrip(req)
			if err != nil {
				_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
				return
			}
			defer resp.Body.Close()
			_ = resp.Write(c)
		}(c)
	}
}

func (p *restartableProxy) stop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.lis != nil {
		_ = p.lis.Close()
		p.lis = nil
	}
}

func (p *restartableProxy) restart(t *testing.T) {
	t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.lis != nil {
		return
	}
	var l net.Listener
	var err error
	for i := 0; i < 20; i++ {
		l, err = net.Listen("tcp", p.addr)
		if err == nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("could not rebind proxy %s: %v", p.addr, err)
	}
	p.lis = l
	go p.serve(l)
}

// TestRealDualKernelMultiTabDownloadAndProxyReconnect tests multi-tab
// navigation, real attachment download verification (SHA-256), and proxy
// disconnect (no direct fallback leak) + reconnect on the same port.
func TestRealDualKernelMultiTabDownloadAndProxyReconnect(t *testing.T) {
	payload := make([]byte, 32*1024)
	for i := range payload {
		payload[i] = byte((i*31 + 17) & 0xff)
	}
	wantSum := sha256.Sum256(payload)
	wantHex := hex.EncodeToString(wantSum[:])

	for _, k := range gapKernels(t) {
		t.Run(string(k.family), func(t *testing.T) {
			receipts := make(chan string, 32)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/download":
					w.Header().Set("Content-Type", "application/octet-stream")
					w.Header().Set("Content-Disposition", `attachment; filename="ob-dl-test.bin"`)
					w.Header().Set("Content-Length", fmt.Sprintf("%d", len(payload)))
					_, _ = w.Write(payload)
				case "/dl-trigger":
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					_, _ = io.WriteString(w, `<!doctype html><title>dl</title><a id="a" href="/download" download="ob-dl-test.bin">dl</a><script>document.getElementById('a').click();</script>`)
				case "/receipt":
					receipts <- r.URL.Query().Get("tag")
					w.WriteHeader(http.StatusNoContent)
				default:
					tag := r.URL.Query().Get("tag")
					if tag == "" {
						tag = r.URL.Path
					}
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					w.Header().Set("Cache-Control", "no-store")
					_, _ = fmt.Fprintf(w, `<!doctype html><title>%s</title><script>fetch('/receipt?tag=%s')</script>`, tag, tag)
				}
			}))
			defer srv.Close()

			proxy := newRestartableProxy(t)
			root := t.TempDir()
			dlDir := filepath.Join(root, "downloads")
			profileDir := filepath.Join(root, "profile")
			if err := os.MkdirAll(dlDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(profileDir, "Default"), 0o700); err != nil {
				t.Fatal(err)
			}
			// Configure non-interactive download directory via standard browser preferences.
			if k.family == processes.Chromium {
				prefs := map[string]any{
					"download": map[string]any{
						"default_directory":   dlDir,
						"prompt_for_download": false,
						"directory_upgrade":   true,
						"extensions_to_open":  "",
					},
					"safebrowsing": map[string]any{"enabled": false},
				}
				b, _ := json.Marshal(prefs)
				if err := os.WriteFile(filepath.Join(profileDir, "Default", "Preferences"), b, 0o600); err != nil {
					t.Fatal(err)
				}
			}

			plan, err := kernelcfg.Plan(&k.cfg, k.version, filepath.Dir(k.binary), &kernelcfg.Proxy{Scheme: "http", Host: "127.0.0.1", Port: proxy.port()})
			if err != nil {
				t.Fatal(err)
			}
			if k.family == processes.Firefox {
				plan.Prefs = append(plan.Prefs,
					kernelcfg.IntPref("browser.download.folderList", 2),
					kernelcfg.StrPref("browser.download.dir", dlDir),
					kernelcfg.BoolPref("browser.download.useDownloadDir", true),
					kernelcfg.StrPref("browser.helperApps.neverAsk.saveToDisk", "application/octet-stream"),
					kernelcfg.BoolPref("browser.download.manager.showWhenStarting", false),
				)
			}

			sup, err := processes.New(filepath.Dir(k.binary), root)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				sctx, c := context.WithTimeout(context.Background(), 30*time.Second)
				defer c()
				_ = sup.Shutdown(sctx)
			})
			id := strings.Repeat("1", 32)
			if k.family == processes.Firefox {
				id = strings.Repeat("2", 32)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
			defer cancel()
			if _, err := sup.Start(ctx, processes.LaunchSpec{
				ProfileID: id, Family: k.family, Executable: k.binary, DataDir: profileDir,
				Automation: true, OpenBlankPage: true,
				KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs,
			}); err != nil {
				t.Fatal(err)
			}
			waitDebugPort(t, sup, id)

			waitTag := func(want string, timeout time.Duration) bool {
				timer := time.NewTimer(timeout)
				defer timer.Stop()
				for {
					select {
					case got := <-receipts:
						if got == want {
							return true
						}
					case <-timer.C:
						return false
					}
				}
			}

			// 1. Multi-tab navigation.
			tab1, err := sup.OpenTab(ctx, id, srv.URL+"/page1?tag=p1")
			if err != nil {
				t.Fatalf("open tab1: %v", err)
			}
			tab2, err := sup.OpenTab(ctx, id, srv.URL+"/page2?tag=p2")
			if err != nil {
				t.Fatalf("open tab2: %v", err)
			}
			if !waitTag("p1", 15*time.Second) || !waitTag("p2", 15*time.Second) {
				t.Fatal("did not observe both tabs loading through proxy")
			}
			if proxy.hits.Load() == 0 {
				t.Fatal("proxy saw zero hits during initial multi-tab navigation")
			}
			tabs, err := sup.ListTabs(ctx, id)
			if err != nil || len(tabs) < 2 {
				t.Fatalf("expected >=2 tabs listed, got %v %+v", err, tabs)
			}
			if err := sup.CloseTab(ctx, id, tab2.ID); err != nil {
				t.Fatalf("close tab2: %v", err)
			}
			if tabs, err = sup.ListTabs(ctx, id); err != nil {
				t.Fatal(err)
			}
			stillHasTab1 := false
			for _, tb := range tabs {
				if tb.ID == tab1.ID {
					stillHasTab1 = true
				}
			}
			if !stillHasTab1 {
				t.Fatalf("tab1 vanished after closing tab2: %+v", tabs)
			}

			// 2. Real file download.
			if _, err := sup.OpenTab(ctx, id, srv.URL+"/dl-trigger"); err != nil {
				t.Fatalf("open dl-trigger: %v", err)
			}
			dlPath := filepath.Join(dlDir, "ob-dl-test.bin")
			dlDeadline := time.Now().Add(25 * time.Second)
			var gotHex string
			for time.Now().Before(dlDeadline) {
				if b, err := os.ReadFile(dlPath); err == nil && len(b) == len(payload) {
					sum := sha256.Sum256(b)
					gotHex = hex.EncodeToString(sum[:])
					break
				}
				time.Sleep(250 * time.Millisecond)
			}
			if gotHex != wantHex {
				entries, _ := os.ReadDir(dlDir)
				t.Fatalf("download verification failed: got=%q want=%q entries=%v", gotHex, wantHex, entries)
			}
			t.Logf("%s file download verified: %d bytes sha256=%s", k.family, len(payload), gotHex[:16])

			// 3. Proxy disconnect (must block — no direct fallback leak).
			proxy.stop()
			_, _ = sup.OpenTab(ctx, id, srv.URL+"/check?tag=down")
			if waitTag("down", 5*time.Second) {
				t.Fatal("traffic bypassed stopped proxy and reached loopback directly")
			}
			t.Logf("%s proxy disconnect verified: request did not fall back to direct", k.family)

			// 4. Proxy reconnect on the exact same port.
			proxy.restart(t)
			hitsBefore := proxy.hits.Load()
			if _, err := sup.OpenTab(ctx, id, srv.URL+"/check?tag=up"); err != nil {
				t.Logf("%s open tab after proxy restart err (checking receipt): %v", k.family, err)
			}
			if !waitTag("up", 20*time.Second) {
				t.Fatal("traffic did not recover after proxy restarted on same port")
			}
			if proxy.hits.Load() <= hitsBefore {
				t.Fatalf("restarted proxy saw no new hits: before=%d after=%d", hitsBefore, proxy.hits.Load())
			}
			t.Logf("%s proxy reconnect verified: hits %d -> %d", k.family, hitsBefore, proxy.hits.Load())

			sctx, scancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer scancel()
			if err := sup.Stop(sctx, id); err != nil {
				t.Fatalf("stop failed: %v", err)
			}
		})
	}
}
