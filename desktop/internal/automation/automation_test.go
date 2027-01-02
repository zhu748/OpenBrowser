package automation

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

type fakeDriver struct {
	mu      sync.Mutex
	tabs    map[string][]processes.Tab
	clicks  []string
	typed   []string
	reloads int
	cookies []processes.Cookie
}

func newFakeDriver() *fakeDriver {
	return &fakeDriver{
		tabs: map[string][]processes.Tab{
			"p1": {{ID: "t1", URL: "http://127.0.0.1:8080/", Title: "Start"}},
		},
		cookies: []processes.Cookie{{Name: "sid", Value: "SECRET_COOKIE_VALUE_DO_NOT_LOG", Domain: "127.0.0.1", Path: "/"}},
	}
}

func (f *fakeDriver) ListTabs(_ context.Context, pid string) ([]processes.Tab, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]processes.Tab, len(f.tabs[pid]))
	copy(out, f.tabs[pid])
	return out, nil
}
func (f *fakeDriver) OpenTab(_ context.Context, pid, rawURL string) (processes.Tab, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	t := processes.Tab{ID: "t-new", URL: rawURL, Title: "Opened"}
	f.tabs[pid] = append(f.tabs[pid], t)
	return t, nil
}
func (f *fakeDriver) CloseTab(_ context.Context, pid, target string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	var next []processes.Tab
	for _, t := range f.tabs[pid] {
		if t.ID != target {
			next = append(next, t)
		}
	}
	f.tabs[pid] = next
	return nil
}
func (f *fakeDriver) NavigateTab(_ context.Context, pid, targetID, rawURL string) (processes.Tab, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.tabs[pid] {
		if targetID == "" || f.tabs[pid][i].ID == targetID {
			f.tabs[pid][i].URL = rawURL
			f.tabs[pid][i].Title = "Navigated"
			return f.tabs[pid][i], nil
		}
	}
	return processes.Tab{ID: targetID, URL: rawURL}, nil
}
func (f *fakeDriver) ReloadTab(_ context.Context, _, _ string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reloads++
	return nil
}
func (f *fakeDriver) EvalRead(_ context.Context, _, _, expr string) (string, error) {
	return "eval:" + expr, nil
}
func (f *fakeDriver) ClickSelector(_ context.Context, _, _, sel string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clicks = append(f.clicks, sel)
	return nil
}
func (f *fakeDriver) TypeText(_ context.Context, _, _, sel, text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.typed = append(f.typed, sel+"="+text)
	return nil
}
func (f *fakeDriver) ExportCookies(_ context.Context, _ string) ([]processes.Cookie, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cookies, nil
}

func TestStoreHubTemplatesSkillsAndZip(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	// Ensure zero third-party vendor names in built-in skills or hub.
	skills, err := s.ListSkills()
	if err != nil {
		t.Fatal(err)
	}
	if len(skills) != 4 {
		t.Fatalf("expected 4 builtin skills, got %d", len(skills))
	}
	for _, sk := range skills {
		if strings.Contains(strings.ToLower(sk.Name+sk.Content), "roxybrowser") {
			t.Fatalf("unexpected vendor name in skill %q", sk.Name)
		}
	}
	if err := s.DeleteSkill(skills[0].ID); !errors.Is(err, ErrBuiltin) {
		t.Fatalf("expected ErrBuiltin deleting builtin skill, got %v", err)
	}
	toggled, err := s.SetSkillEnabled(skills[0].ID, false)
	if err != nil || toggled.Enabled {
		t.Fatalf("toggle failed: %+v %v", toggled, err)
	}

	// Custom skill CRUD.
	custom, err := s.SaveSkill("my-skill", "# Hello", "local")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteSkill(custom.ID); err != nil {
		t.Fatal(err)
	}

	// Hub install & template CRUD.
	hub := BuiltinHub()
	if len(hub) != 4 {
		t.Fatalf("expected 4 hub items, got %d", len(hub))
	}
	tpl, err := s.InstallHubItem(hub[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	dup, err := s.DuplicateTemplate(tpl.ID)
	if err != nil || dup.ID == tpl.ID {
		t.Fatalf("duplicate failed: %+v %v", dup, err)
	}
	if err := s.DeleteTemplate(dup.ID); err != nil {
		t.Fatal(err)
	}

	// Reject non-http(s) URLs.
	if _, err := ValidateSteps([]Step{{Action: ActionOpenTab, URL: "file:///etc/passwd"}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected invalid URL error, got %v", err)
	}
	if _, err := ValidateSteps([]Step{{Action: ActionNavigate, URL: "javascript:alert(1)"}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected invalid scheme error, got %v", err)
	}

	// Valid ZIP import.
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, _ := zw.Create("demo/SKILL.md")
	_, _ = w.Write([]byte("# Imported skill"))
	_ = zw.Close()
	zsk, err := s.ImportSkillZip("", buf.Bytes())
	if err != nil || zsk.Name != "demo" {
		t.Fatalf("zip import failed: %+v %v", zsk, err)
	}

	// Zip-slip rejection.
	var bad bytes.Buffer
	zw2 := zip.NewWriter(&bad)
	w2, _ := zw2.Create("../evil/SKILL.md")
	_, _ = w2.Write([]byte("nope"))
	_ = zw2.Close()
	if _, err := s.ImportSkillZip("evil", bad.Bytes()); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected zip traversal rejection, got %v", err)
	}
}

func TestRunnerExecutionAndNoCookieLeak(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	drv := newFakeDriver()
	runner := NewRunner(s, func() (BrowserDriver, error) { return drv, nil })
	defer runner.Close()

	task, err := s.SaveTask(Task{
		Name:       "smoke",
		ProfileIDs: []string{"p1"},
		Steps: []Step{
			{Action: ActionOpenTab, URL: "http://127.0.0.1:8080/page"},
			{Action: ActionNavigate, URL: "http://127.0.0.1:8080/next"},
			{Action: ActionReload},
			{Action: ActionTypeText, Selector: "#q", Text: "hello"},
			{Action: ActionClickSelector, Selector: "#go"},
			{Action: ActionEvalRead, Expression: "document.title"},
			{Action: ActionExportCookies},
			{Action: ActionListTabs},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runner.StartTask(context.Background(), task.ID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		runs, _ := s.ListRuns(10)
		if len(runs) == 1 && runs[0].Status == "completed" {
			if len(runs[0].Logs) != 8 {
				t.Fatalf("expected 8 logs, got %d", len(runs[0].Logs))
			}
			for _, l := range runs[0].Logs {
				if strings.Contains(l.Output, "SECRET_COOKIE_VALUE_DO_NOT_LOG") {
					t.Fatalf("cookie value leaked in run log: %+v", l)
				}
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("task did not complete in time")
}
