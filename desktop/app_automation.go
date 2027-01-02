package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
)

type automationState struct {
	mu     sync.Mutex
	store  *automation.Store
	runner *automation.Runner
}

func (a *App) automationBrowserDriver() (automation.BrowserDriver, error) {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	drv, ok := m.(automation.BrowserDriver)
	if !ok || m == nil {
		return nil, errTabsUnavailable
	}
	return drv, nil
}

func (a *App) automationService() (*automation.Store, *automation.Runner, error) {
	st := a.automation
	st.mu.Lock()
	defer st.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, nil, err
	}
	if st.store != nil && st.runner != nil {
		return st.store, st.runner, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, nil, err
	}
	store, err := automation.Open(filepath.Join(root, "automation"))
	if err != nil {
		return nil, nil, err
	}
	runner := automation.NewRunner(store, a.automationBrowserDriver)
	runner.StartScheduler(a.ctx)
	st.store = store
	st.runner = runner
	return store, runner, nil
}

func (a *App) closeAutomation() {
	st := a.automation
	st.mu.Lock()
	runner := st.runner
	store := st.store
	st.runner = nil
	st.store = nil
	st.mu.Unlock()
	if runner != nil {
		runner.Close()
	}
	if store != nil {
		_ = store.Close()
	}
}

func (a *App) ListHubTemplates() []automation.HubItem {
	return automation.BuiltinHub()
}

func (a *App) InstallHubTemplate(hubID string) (automation.Template, error) {
	s, _, err := a.automationService()
	if err != nil {
		return automation.Template{}, err
	}
	return s.InstallHubItem(hubID)
}

func (a *App) ListAutomationTemplates() ([]automation.Template, error) {
	s, _, err := a.automationService()
	if err != nil {
		return nil, err
	}
	return s.ListTemplates()
}

func (a *App) SaveAutomationTemplate(in automation.Template) (automation.Template, error) {
	s, _, err := a.automationService()
	if err != nil {
		return automation.Template{}, err
	}
	return s.SaveTemplate(in)
}

func (a *App) DuplicateAutomationTemplate(id string) (automation.Template, error) {
	s, _, err := a.automationService()
	if err != nil {
		return automation.Template{}, err
	}
	return s.DuplicateTemplate(id)
}

func (a *App) DeleteAutomationTemplate(id string) error {
	s, _, err := a.automationService()
	if err != nil {
		return err
	}
	return s.DeleteTemplate(id)
}

func (a *App) ExportAutomationTemplateJSON(id string) (string, error) {
	s, _, err := a.automationService()
	if err != nil {
		return "", err
	}
	t, err := s.GetTemplate(id)
	if err != nil {
		return "", err
	}
	b, err := json.MarshalIndent(t, "", "  ")
	return string(b), err
}

func (a *App) ImportAutomationTemplateJSON(raw string) (automation.Template, error) {
	if len(raw) == 0 || len(raw) > 256*1024 {
		return automation.Template{}, automation.ErrInvalid
	}
	var t automation.Template
	if err := json.Unmarshal([]byte(raw), &t); err != nil {
		return automation.Template{}, automation.ErrInvalid
	}
	t.ID = ""
	t.Source = "import"
	s, _, err := a.automationService()
	if err != nil {
		return automation.Template{}, err
	}
	return s.SaveTemplate(t)
}

func (a *App) ListAutomationTasks() ([]automation.Task, error) {
	s, _, err := a.automationService()
	if err != nil {
		return nil, err
	}
	return s.ListTasks()
}

func (a *App) SaveAutomationTask(in automation.Task) (automation.Task, error) {
	s, _, err := a.automationService()
	if err != nil {
		return automation.Task{}, err
	}
	return s.SaveTask(in)
}

func (a *App) DeleteAutomationTask(id string) error {
	s, r, err := a.automationService()
	if err != nil {
		return err
	}
	r.Cancel(id)
	return s.DeleteTask(id)
}

func (a *App) RunAutomationTask(id string) ([]automation.Run, error) {
	_, r, err := a.automationService()
	if err != nil {
		return nil, err
	}
	return r.StartTask(a.ctx, id)
}

func (a *App) CancelAutomationTask(id string) bool {
	_, r, err := a.automationService()
	if err != nil {
		return false
	}
	return r.Cancel(id)
}

func (a *App) ListAutomationRuns(limit int) ([]automation.Run, error) {
	s, _, err := a.automationService()
	if err != nil {
		return nil, err
	}
	return s.ListRuns(limit)
}

func (a *App) ListAutomationSkills() ([]automation.Skill, error) {
	s, _, err := a.automationService()
	if err != nil {
		return nil, err
	}
	return s.ListSkills()
}

func (a *App) SaveAutomationSkill(name, content string) (automation.Skill, error) {
	s, _, err := a.automationService()
	if err != nil {
		return automation.Skill{}, err
	}
	return s.SaveSkill(name, content, "local")
}

func (a *App) SetAutomationSkillEnabled(id string, enabled bool) (automation.Skill, error) {
	s, _, err := a.automationService()
	if err != nil {
		return automation.Skill{}, err
	}
	return s.SetSkillEnabled(id, enabled)
}

func (a *App) DeleteAutomationSkill(id string) error {
	s, _, err := a.automationService()
	if err != nil {
		return err
	}
	return s.DeleteSkill(id)
}

func (a *App) ImportAutomationSkillZip(name, base64Zip string) (automation.Skill, error) {
	if len(base64Zip) == 0 || len(base64Zip) > 4*1024*1024 {
		return automation.Skill{}, errors.New("invalid skill archive size")
	}
	raw, err := base64.StdEncoding.DecodeString(base64Zip)
	if err != nil {
		return automation.Skill{}, automation.ErrInvalid
	}
	s, _, err := a.automationService()
	if err != nil {
		return automation.Skill{}, err
	}
	return s.ImportSkillZip(name, raw)
}
