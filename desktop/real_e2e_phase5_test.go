//go:build linux && amd64

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/localapi"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/windowsync"
)

type realMCPController struct {
	sup *processes.Supervisor
}

func (r realMCPController) StartProfile(ctx context.Context, id string) error { return nil }
func (r realMCPController) StopProfile(ctx context.Context, id string) error {
	return r.sup.Stop(ctx, id)
}
func (r realMCPController) ListTabs(ctx context.Context, id string) ([]processes.Tab, error) {
	return r.sup.ListTabs(ctx, id)
}
func (r realMCPController) OpenTab(ctx context.Context, id, rawURL string) (processes.Tab, error) {
	return r.sup.OpenTab(ctx, id, rawURL)
}
func (r realMCPController) CloseTab(ctx context.Context, id, target string) error {
	return r.sup.CloseTab(ctx, id, target)
}
func (r realMCPController) ExportCookies(ctx context.Context, id string) ([]processes.Cookie, error) {
	return nil, nil
}
func (r realMCPController) ImportCookies(ctx context.Context, id string, cookies []processes.Cookie) error {
	return nil
}
func (r realMCPController) NavigateTab(ctx context.Context, id, target, rawURL string) (processes.Tab, error) {
	return r.sup.NavigateTab(ctx, id, target, rawURL)
}
func (r realMCPController) ReloadTab(ctx context.Context, id, target string) error {
	return r.sup.ReloadTab(ctx, id, target)
}
func (r realMCPController) EvalRead(ctx context.Context, id, target, expr string) (string, error) {
	return r.sup.EvalRead(ctx, id, target, expr)
}
func (r realMCPController) ListAutomationTasks(ctx context.Context) ([]automation.Task, error) {
	return []automation.Task{}, nil
}
func (r realMCPController) RunAutomationTask(ctx context.Context, taskID string) ([]automation.Run, error) {
	return []automation.Run{{TaskID: taskID}}, nil
}
func (r realMCPController) WindowSyncStatus(ctx context.Context) (windowsync.Status, error) {
	return windowsync.Status{Running: false}, nil
}

func TestRealMCPAndWindowBounds(t *testing.T) {
	if os.Getenv("OB_RUN_PHASE4_REAL_E2E") != "1" {
		t.Skip("set OB_RUN_PHASE4_REAL_E2E=1 to run against cached real kernels")
	}
	kernelRoot := "/home/antigravity/.cache/ob-test-kernels"
	fcExe := filepath.Join(kernelRoot, "fc-158", "chrome")
	ccExe := filepath.Join(kernelRoot, "camoucat-54", "camoucat")
	lab := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>MCP Live Lab</title></head><body><h1>OK</h1></body></html>`))
	}))
	defer lab.Close()

	root := t.TempDir()
	store, err := profiledb.Open(filepath.Join(root, "profiles"))
	if err != nil {
		t.Fatal(err)
	}
	sup, err := processes.New(kernelRoot, store.DataRoot())
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = sup.Shutdown(ctx)
		_ = store.Close()
	}()

	pFC, err := store.CreateProfile(profiledb.ProfileDraft{Name: "mcp-fc", Family: profiledb.Chromium, Version: "158", KernelDigest: strings.Repeat("c", 64)})
	if err != nil {
		t.Fatal(err)
	}
	pCC, err := store.CreateProfile(profiledb.ProfileDraft{Name: "mcp-cc", Family: profiledb.Firefox, Version: "54", KernelDigest: strings.Repeat("d", 64)})
	if err != nil {
		t.Fatal(err)
	}
	_ = kernels.HostPlatform()

	launch := func(p profiledb.Profile, exe string) {
		dir, err := store.PrepareDataDir(p.ID, p.Revision)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sup.Start(context.Background(), processes.LaunchSpec{
			ProfileID:     p.ID,
			Family:        processes.Family(p.Family),
			Executable:    exe,
			DataDir:       dir,
			OpenBlankPage: true,
			Automation:    true,
		}); err != nil {
			t.Fatalf("launch %s failed: %v", p.Name, err)
		}
		waitForAutomationPort(t, sup, p.ID, 25*time.Second)
	}
	launch(pFC, fcExe)
	launch(pCC, ccExe)

	src, err := localapi.FromStores(store, sup.List)
	if err != nil {
		t.Fatal(err)
	}
	apiSrv, tok, err := localapi.StartWithController(context.Background(), src, realMCPController{sup: sup})
	if err != nil {
		t.Fatal(err)
	}
	defer apiSrv.Close()

	mcpCall := func(id int, method string, params any) map[string]any {
		body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		req, _ := http.NewRequest(http.MethodPost, "http://"+apiSrv.Address()+"/mcp", strings.NewReader(string(body)))
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Content-Type", "application/json")
		res, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
		if err != nil {
			t.Fatalf("mcp %s failed: %v", method, err)
		}
		defer res.Body.Close()
		var out map[string]any
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatalf("mcp decode %s failed: %v", method, err)
		}
		return out
	}

	_ = mcpCall(1, "initialize", map[string]any{})
	toolsResp := mcpCall(2, "tools/list", map[string]any{})
	resObj := toolsResp["result"].(map[string]any)
	if len(resObj["tools"].([]any)) != 14 {
		t.Fatalf("expected 14 tools, got %v", resObj["tools"])
	}
	for _, p := range []profiledb.Profile{pFC, pCC} {
		mcpCall(3, "tools/call", map[string]any{"name": "navigate_tab", "arguments": map[string]any{"id": p.ID, "url": lab.URL + "/"}})
		time.Sleep(350 * time.Millisecond)
		ev := mcpCall(4, "tools/call", map[string]any{"name": "eval_read", "arguments": map[string]any{"id": p.ID, "expression": "document.title"}})
		raw, _ := json.Marshal(ev)
		if !strings.Contains(string(raw), "MCP Live Lab") {
			t.Fatalf("MCP eval_read on %s did not return title: %s", p.Name, string(raw))
		}
	}

	// Token rotation invalidates old bearer token immediately.
	newTok, err := apiSrv.RotateToken()
	if err != nil || newTok == tok {
		t.Fatalf("token rotation failed: %v", err)
	}
	badReq, _ := http.NewRequest(http.MethodGet, "http://"+apiSrv.Address()+"/preview/v1/status", nil)
	badReq.Header.Set("Authorization", "Bearer "+tok)
	badRes, err := (&http.Client{Timeout: 5 * time.Second}).Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old token expected 401, got %d", badRes.StatusCode)
	}

	// Window bounds: supported on Chromium CDP, explicitly unsupported on Camoucat BiDi.
	syncSvc, err := windowsync.Open(filepath.Join(root, "windowsync"), func() (windowsync.BrowserDriver, error) { return sup, nil })
	if err != nil {
		t.Fatal(err)
	}
	defer syncSvc.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	rep, err := syncSvc.ApplyLayout(ctx, []string{pFC.ID}, "grid")
	if err != nil || !rep.Results[0].OK {
		t.Fatalf("Chromium ApplyLayout failed: rep=%+v err=%v", rep, err)
	}
	if err := sup.SetWindowBounds(ctx, pCC.ID, 0, 0, 800, 600); !errors.Is(err, processes.ErrWindowBoundsUnsupported) {
		t.Fatalf("Camoucat SetWindowBounds expected ErrWindowBoundsUnsupported, got %v", err)
	}
	t.Logf("PASS: Live 14-tool MCP + token rotation verified on FC-158 & Camoucat-54; SetWindowBounds verified on FC-158!")
}
