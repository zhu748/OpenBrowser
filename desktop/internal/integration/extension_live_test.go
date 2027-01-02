//go:build linux && amd64

package integration

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// Real Fingerprint Chromium: assigned unpacked extensions are loaded into a
// profile through the supervisor (kernel DevTools commands), an extension
// dropped from the assignment is uninstalled on the next launch, and a
// package the kernel refuses is reported instead of counted as loaded.
// Opt-in:
//
//	OPENBROWSER_TEST_FP_CHROMIUM=/path/to/chrome
func TestRealKernelExtensionsThroughSupervisor(t *testing.T) {
	chromium := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM")
	if chromium == "" {
		t.Skip("set OPENBROWSER_TEST_FP_CHROMIUM to run")
	}
	root := t.TempDir()
	store := filepath.Join(root, "extensions", "packages")
	one := writeExtension(t, store, strings.Repeat("1", 64), "One")
	two := writeExtension(t, store, strings.Repeat("2", 64), "Two")
	broken := filepath.Join(store, strings.Repeat("3", 64), "content")
	if err := os.MkdirAll(broken, 0o700); err != nil {
		t.Fatal(err)
	}
	dataRoot := filepath.Join(root, "data")
	if err := os.MkdirAll(dataRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	sup, err := processes.New(filepath.Dir(chromium), dataRoot)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		sctx, c := context.WithTimeout(context.Background(), 30*time.Second)
		defer c()
		_ = sup.Shutdown(sctx)
	})
	dir := filepath.Join(root, "data", "profile")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("9", 32)
	launch := func(dirs []string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		if _, err := sup.Start(ctx, processes.LaunchSpec{ProfileID: id, Family: processes.Chromium, Executable: chromium, DataDir: dir, Automation: true, OpenBlankPage: true,
			Extensions: dirs, ExtensionRoot: store}); err != nil {
			t.Fatal(err)
		}
		waitDebugPort(t, sup, id)
		deadline := time.Now().Add(20 * time.Second)
		for {
			st, _ := sup.Status(id)
			if st.ExtensionsLoaded > 0 || len(st.ExtensionFailures) > 0 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("extension reconciliation never reported: %+v", st)
			}
			time.Sleep(100 * time.Millisecond)
		}
		st, _ := sup.Status(id)
		t.Logf("launched with %d assigned: loaded=%d failures=%v", len(dirs), st.ExtensionsLoaded, st.ExtensionFailures)
	}
	launch([]string{one, broken})
	st, _ := sup.Status(id)
	if st.ExtensionsLoaded != 1 || len(st.ExtensionFailures) != 1 || !strings.Contains(st.ExtensionFailures[0], strings.Repeat("3", 12)) || strings.Contains(st.ExtensionFailures[0], root) {
		t.Fatalf("broken package not reported by id without a path: %+v", st)
	}
	names := installedExtensionNames(t, st.DebugPort)
	if len(names) != 1 || names[0] != "One" {
		t.Fatalf("kernel did not list exactly the loaded package: %v", names)
	}
	if err := sup.Stop(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	waitState(t, sup, id, processes.Exited, 30*time.Second)
	// Next launch: One is dropped, Two assigned. One must be uninstalled.
	launch([]string{two})
	st, _ = sup.Status(id)
	if st.ExtensionsLoaded != 1 || len(st.ExtensionFailures) != 0 {
		t.Fatalf("second launch: %+v", st)
	}
	names = installedExtensionNames(t, st.DebugPort)
	if len(names) != 1 || names[0] != "Two" {
		t.Fatalf("dropped package still installed or new one missing: %v", names)
	}
	// Paths outside the managed store are refused before any launch.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := sup.Start(ctx, processes.LaunchSpec{ProfileID: strings.Repeat("8", 32), Family: processes.Chromium, Executable: chromium, DataDir: dir, Automation: true,
		Extensions: []string{t.TempDir()}, ExtensionRoot: store}); err == nil {
		t.Fatal("extension directory outside the managed store accepted")
	}
}

func writeExtension(t *testing.T, store, id, name string) string {
	t.Helper()
	dir := filepath.Join(store, id, "content")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := fmt.Sprintf(`{"manifest_version":3,"name":%q,"version":"1.0","background":{"service_worker":"sw.js"}}`, name)
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sw.js"), []byte("chrome.runtime.onInstalled.addListener(()=>{});\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

// installedExtensionNames asks the kernel directly which extensions it has
// installed, independent of the supervisor's own bookkeeping.
func installedExtensionNames(t *testing.T, port int) []string {
	t.Helper()
	var result struct {
		Extensions []struct {
			Name string `json:"name"`
		} `json:"extensions"`
	}
	callChromiumBrowser(t, port, "Extensions.getExtensions", nil, &result)
	names := make([]string, 0, len(result.Extensions))
	for _, e := range result.Extensions {
		names = append(names, e.Name)
	}
	return names
}

func callChromiumBrowser(t *testing.T, port int, method string, params map[string]any, result any) {
	t.Helper()
	host := fmt.Sprintf("127.0.0.1:%d", port)
	client := http.Client{Timeout: 5 * time.Second}
	res, err := client.Get("http://" + host + "/json/version")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		WS string `json:"webSocketDebuggerUrl"`
	}
	defer res.Body.Close()
	if err := json.NewDecoder(res.Body).Decode(&v); err != nil {
		t.Fatal(err)
	}
	endpoint, err := url.Parse(v.WS)
	if err != nil || endpoint.Scheme != "ws" || endpoint.Host != host || endpoint.User != nil {
		t.Fatal("unexpected browser socket")
	}
	dialer := websocket.Dialer{HandshakeTimeout: 5 * time.Second}
	ws, _, err := dialer.Dial(endpoint.String(), nil)
	if err != nil {
		t.Fatal(err)
	}
	// Browser-scoped test settings stay active for the life of the DevTools session.
	t.Cleanup(func() { _ = ws.Close() })
	deadline := time.Now().Add(5 * time.Second)
	_ = ws.SetWriteDeadline(deadline)
	_ = ws.SetReadDeadline(deadline)
	if params == nil {
		params = map[string]any{}
	}
	if err := ws.WriteJSON(map[string]any{"id": 1, "method": method, "params": params}); err != nil {
		t.Fatal(err)
	}
	var out struct {
		Error  json.RawMessage `json:"error"`
		Result json.RawMessage `json:"result"`
	}
	if err := ws.ReadJSON(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.Error) != 0 {
		t.Fatalf("%s: %s", method, out.Error)
	}
	if result != nil {
		if err := json.Unmarshal(out.Result, result); err != nil {
			t.Fatal(err)
		}
	}
}
