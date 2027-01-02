package aiagent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

type stubDriver struct{}

func (stubDriver) ListTabs(context.Context, string) ([]processes.Tab, error) {
	return []processes.Tab{{ID: "t1", URL: "http://127.0.0.1/", Title: "Home"}}, nil
}
func (stubDriver) OpenTab(_ context.Context, _, u string) (processes.Tab, error) {
	return processes.Tab{ID: "t2", URL: u, Title: "Opened"}, nil
}
func (stubDriver) CloseTab(context.Context, string, string) error { return nil }
func (stubDriver) NavigateTab(_ context.Context, _, id, u string) (processes.Tab, error) {
	return processes.Tab{ID: id, URL: u, Title: "Nav"}, nil
}
func (stubDriver) ReloadTab(context.Context, string, string) error        { return nil }
func (stubDriver) EvalRead(context.Context, string, string, string) (string, error) {
	return "Mock Title", nil
}
func (stubDriver) ClickSelector(context.Context, string, string, string) error { return nil }
func (stubDriver) TypeText(context.Context, string, string, string, string) error {
	return nil
}
func (stubDriver) ExportCookies(context.Context, string) ([]processes.Cookie, error) {
	return nil, nil
}

func TestLocalPlannerAndOpenAICompatibleMaskedKey(t *testing.T) {
	autoStore, err := automation.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer autoStore.Close()
	runner := automation.NewRunner(autoStore, func() (automation.BrowserDriver, error) { return stubDriver{}, nil })
	defer runner.Close()

	svc, err := Open(t.TempDir(), runner)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	// Offline deterministic plan + approve + run.
	res, err := svc.Send(context.Background(), "", "打开 https://example.com 并读取标题", []string{"p1"}, []string{"automation-script-writing"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Assistant.Plan) < 2 || res.Assistant.RunStatus != "pending_approval" {
		t.Fatalf("unexpected plan: %+v", res.Assistant)
	}
	done, err := svc.ApproveAndRun(context.Background(), res.Conversation.ID, res.Assistant.ID, []string{"p1"})
	if err != nil || done.RunStatus != "completed" {
		t.Fatalf("expected completed run: %+v %v", done, err)
	}

	// OpenAI-compatible HTTP endpoint + API key masking.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-test-secret-9876" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{
				"message": map[string]string{
					"content": `{"reply":"planned","steps":[{"action":"list_tabs"}]}`,
				},
			}},
		})
	}))
	defer srv.Close()

	cfgView, err := svc.SaveConfig("openai-compatible", srv.URL, "test-model", "sk-test-secret-9876", false, false)
	if err != nil {
		t.Fatal(err)
	}
	if !cfgView.HasAPIKey || strings.Contains(cfgView.APIKeyPreview, "sk-test-secret") || !strings.HasSuffix(cfgView.APIKeyPreview, "9876") {
		t.Fatalf("api key masking failed: %+v", cfgView)
	}
	res2, err := svc.Send(context.Background(), res.Conversation.ID, "anything", []string{"p1"}, nil, "")
	if err != nil || len(res2.Assistant.Plan) != 1 || res2.Assistant.Plan[0].Action != automation.ActionListTabs {
		t.Fatalf("openai compatible plan failed: %+v %v", res2, err)
	}
}
