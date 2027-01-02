package localapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/windowsync"
)

type fakeExtended struct {
	fakeController
	lastNav string
}

func (f *fakeExtended) NavigateTab(ctx context.Context, id, target, rawURL string) (processes.Tab, error) {
	f.lastNav = rawURL
	return processes.Tab{ID: "t1", URL: rawURL, Title: "Navigated"}, nil
}
func (f *fakeExtended) ReloadTab(ctx context.Context, id, target string) error {
	return f.record("reload "+id, nil)
}
func (f *fakeExtended) EvalRead(ctx context.Context, id, target, expr string) (string, error) {
	return "UA-OK", nil
}
func (f *fakeExtended) ListAutomationTasks(ctx context.Context) ([]automation.Task, error) {
	return []automation.Task{{ID: "task-1", Name: "Demo"}}, nil
}
func (f *fakeExtended) RunAutomationTask(ctx context.Context, taskID string) ([]automation.Run, error) {
	return []automation.Run{{TaskID: taskID, Status: "queued"}}, nil
}
func (f *fakeExtended) WindowSyncStatus(ctx context.Context) (windowsync.Status, error) {
	return windowsync.Status{Running: false, SyncCount: 2}, nil
}

func extHandler(c Controller) http.Handler {
	h := &apiHandler{source: example(&testing.T{}), controller: c, authority: host, active: make(chan struct{}, 8)}
	h.setTokenDigest(sha256.Sum256([]byte(testToken)))
	return h.handler(2 * time.Second)
}

func TestExtendedRoutesAndMCP(t *testing.T) {
	fx := &fakeExtended{}
	h := extHandler(fx)

	call := func(method, target, body string) *httptest.ResponseRecorder {
		r := request(method, target)
		if body != "" {
			r.Body = io.NopCloser(strings.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
		}
		return invoke(h, r)
	}

	if w := call(http.MethodGet, "/preview/v1/automation/tasks", ""); w.Code != http.StatusOK {
		t.Fatalf("tasks status=%d body=%s", w.Code, w.Body.String())
	}
	if w := call(http.MethodPost, "/preview/v1/automation/tasks/task-1/run", "{}"); w.Code != http.StatusOK {
		t.Fatalf("run task status=%d body=%s", w.Code, w.Body.String())
	}
	if w := call(http.MethodGet, "/preview/v1/sync/status", ""); w.Code != http.StatusOK {
		t.Fatalf("sync status=%d body=%s", w.Code, w.Body.String())
	}
	if w := call(http.MethodPost, "/preview/v1/profiles/"+id+"/navigate", `{"url":"http://127.0.0.1:8080/ok"}`); w.Code != http.StatusOK || fx.lastNav != "http://127.0.0.1:8080/ok" {
		t.Fatalf("navigate status=%d nav=%q body=%s", w.Code, fx.lastNav, w.Body.String())
	}
	if w := call(http.MethodPost, "/preview/v1/profiles/"+id+"/reload", `{}`); w.Code != http.StatusNoContent {
		t.Fatalf("reload status=%d body=%s", w.Code, w.Body.String())
	}
	if w := call(http.MethodPost, "/preview/v1/profiles/"+id+"/eval", `{"expression":"navigator.userAgent"}`); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "UA-OK") {
		t.Fatalf("eval status=%d body=%s", w.Code, w.Body.String())
	}

	// MCP initialize
	w := call(http.MethodPost, "/mcp", `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "protocolVersion") {
		t.Fatalf("mcp init status=%d body=%s", w.Code, w.Body.String())
	}
	// MCP ping
	w = call(http.MethodPost, "/mcp", `{"jsonrpc":"2.0","id":2,"method":"ping"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("mcp ping status=%d", w.Code)
	}
	// MCP notification returns 202/204/200 without error
	w = call(http.MethodPost, "/mcp", `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	if w.Code >= 400 {
		t.Fatalf("mcp notif status=%d", w.Code)
	}
	// MCP tools/list exposes all 14 tools
	w = call(http.MethodPost, "/mcp", `{"jsonrpc":"2.0","id":3,"method":"tools/list"}`)
	var listResp struct {
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("mcp tools/list decode: %v body=%s", err, w.Body.String())
	}
	if len(listResp.Result.Tools) != 14 {
		t.Fatalf("expected 14 MCP tools, got %d (%s)", len(listResp.Result.Tools), w.Body.String())
	}
	// MCP tools/call eval_read
	w = call(http.MethodPost, "/mcp", `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"eval_read","arguments":{"id":"`+id+`","expression":"document.title"}}}`)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "UA-OK") {
		t.Fatalf("mcp eval_read status=%d body=%s", w.Code, w.Body.String())
	}
	// MCP tools/call navigate_tab
	w = call(http.MethodPost, "/mcp", `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"navigate_tab","arguments":{"id":"`+id+`","url":"http://127.0.0.1:8080/mcp"}}}`)
	if w.Code != http.StatusOK || fx.lastNav != "http://127.0.0.1:8080/mcp" {
		t.Fatalf("mcp navigate_tab status=%d nav=%q body=%s", w.Code, fx.lastNav, w.Body.String())
	}

	// Unauthenticated MCP request rejected
	unauth := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":9,"method":"ping"}`))
	unauth.Host = host
	unauth.RemoteAddr = "127.0.0.1:59132"
	if uw := invoke(h, unauth); uw.Code != http.StatusUnauthorized {
		t.Fatalf("unauth mcp status=%d", uw.Code)
	}
}

func TestRotateToken(t *testing.T) {
	srv, oldTok, err := StartWithController(context.Background(), example(t), &fakeExtended{})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()
	newTok, err := srv.RotateToken()
	if err != nil {
		t.Fatalf("rotate: %v", err)
	}
	if newTok == "" || newTok == oldTok {
		t.Fatalf("expected distinct new token")
	}
	client := &http.Client{Timeout: 2 * time.Second}
	check := func(tok string) int {
		req, _ := http.NewRequest(http.MethodGet, "http://"+srv.Address()+"/preview/v1/status", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("do: %v", err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	if code := check(oldTok); code != http.StatusUnauthorized {
		t.Fatalf("old token should fail with 401, got %d", code)
	}
	if code := check(newTok); code != http.StatusOK {
		t.Fatalf("new token should pass with 200, got %d", code)
	}
}
