package automation

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const (
	MaxNameBytes       = 160
	MaxDescBytes       = 2000
	MaxStepsPerFlow    = 64
	MaxSkillBytes      = 64 * 1024
	MaxProfilesPerTask = 50
	MaxRunLogs         = 200
)

var (
	ErrInvalid  = errors.New("invalid automation input")
	ErrNotFound = errors.New("automation record not found")
	ErrBuiltin  = errors.New("built-in skill cannot be deleted")
	ErrBusy     = errors.New("automation task is already running")
)

type StepAction string

const (
	ActionOpenTab       StepAction = "open_tab"
	ActionNavigate      StepAction = "navigate"
	ActionReload        StepAction = "reload"
	ActionCloseTab      StepAction = "close_tab"
	ActionListTabs      StepAction = "list_tabs"
	ActionWait          StepAction = "wait"
	ActionClickSelector StepAction = "click_selector"
	ActionTypeText      StepAction = "type_text"
	ActionEvalRead      StepAction = "eval_read"
	ActionExportCookies StepAction = "export_cookies"
)

type Step struct {
	Action     StepAction `json:"action"`
	URL        string     `json:"url,omitempty"`
	Target     string     `json:"target,omitempty"`
	Selector   string     `json:"selector,omitempty"`
	Text       string     `json:"text,omitempty"`
	Expression string     `json:"expression,omitempty"`
	WaitMs     int        `json:"waitMs,omitempty"`
	Label      string     `json:"label,omitempty"`
}

type Template struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Category    string `json:"category"`
	Source      string `json:"source"`
	Version     string `json:"version"`
	Steps       []Step `json:"steps"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

type HubItem struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Category    string `json:"category"`
	Badge       string `json:"badge"`
	Version     string `json:"version"`
	Steps       []Step `json:"steps"`
	SkillName   string `json:"skillName,omitempty"`
}

type Task struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	TemplateID      string   `json:"templateId,omitempty"`
	ProfileIDs      []string `json:"profileIds"`
	Steps           []Step   `json:"steps"`
	IntervalSeconds int      `json:"intervalSeconds"`
	Enabled         bool     `json:"enabled"`
	Status          string   `json:"status"`
	LastRunAt       string   `json:"lastRunAt,omitempty"`
	NextRunAt       string   `json:"nextRunAt,omitempty"`
	CreatedAt       string   `json:"createdAt"`
	UpdatedAt       string   `json:"updatedAt"`
}

type StepLog struct {
	Index    int    `json:"index"`
	Action   string `json:"action"`
	Status   string `json:"status"`
	Detail   string `json:"detail,omitempty"`
	Output   string `json:"output,omitempty"`
	Duration int64  `json:"durationMs"`
}

type Run struct {
	ID          string    `json:"id"`
	TaskID      string    `json:"taskId"`
	TaskName    string    `json:"taskName"`
	ProfileID   string    `json:"profileId"`
	Status      string    `json:"status"`
	StartedAt   string    `json:"startedAt"`
	EndedAt     string    `json:"endedAt,omitempty"`
	CurrentStep int       `json:"currentStep"`
	TotalSteps  int       `json:"totalSteps"`
	Error       string    `json:"error,omitempty"`
	Logs        []StepLog `json:"logs"`
}

type Skill struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Content   string `json:"content"`
	Enabled   bool   `json:"enabled"`
	Builtin   bool   `json:"builtin"`
	Source    string `json:"source"`
	Version   string `json:"version"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

func nowISO() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func ValidHTTPURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return fmt.Errorf("%w: only http(s) URLs are allowed", ErrInvalid)
	}
	return nil
}

func ValidateSteps(steps []Step) ([]Step, error) {
	if len(steps) == 0 || len(steps) > MaxStepsPerFlow {
		return nil, fmt.Errorf("%w: steps must contain 1..%d entries", ErrInvalid, MaxStepsPerFlow)
	}
	out := make([]Step, len(steps))
	for i, s := range steps {
		s.URL = strings.TrimSpace(s.URL)
		s.Target = strings.TrimSpace(s.Target)
		s.Selector = strings.TrimSpace(s.Selector)
		s.Expression = strings.TrimSpace(s.Expression)
		s.Label = strings.TrimSpace(s.Label)
		if len(s.Label) > 120 {
			return nil, fmt.Errorf("%w: step label too long", ErrInvalid)
		}
		if len(s.Target) > 128 || strings.ContainsAny(s.Target, "/?#\r\n ") {
			return nil, fmt.Errorf("%w: invalid target id", ErrInvalid)
		}
		switch s.Action {
		case ActionOpenTab, ActionNavigate:
			if err := ValidHTTPURL(s.URL); err != nil {
				return nil, err
			}
		case ActionReload, ActionCloseTab, ActionListTabs, ActionExportCookies:
		case ActionWait:
			if s.WaitMs < 0 || s.WaitMs > 60000 {
				return nil, fmt.Errorf("%w: waitMs must be 0..60000", ErrInvalid)
			}
		case ActionClickSelector:
			if s.Selector == "" || len(s.Selector) > 1024 {
				return nil, fmt.Errorf("%w: invalid selector", ErrInvalid)
			}
		case ActionTypeText:
			if len(s.Selector) > 1024 || len(s.Text) > 16*1024 {
				return nil, fmt.Errorf("%w: invalid type_text input", ErrInvalid)
			}
		case ActionEvalRead:
			if s.Expression == "" || len(s.Expression) > 8*1024 {
				return nil, fmt.Errorf("%w: invalid expression", ErrInvalid)
			}
		default:
			return nil, fmt.Errorf("%w: unknown step action %q", ErrInvalid, s.Action)
		}
		out[i] = s
	}
	return out, nil
}

func validateName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > MaxNameBytes || strings.ContainsAny(name, "\x00\r\n") {
		return "", fmt.Errorf("%w: invalid name", ErrInvalid)
	}
	return name, nil
}

type Store struct {
	mu     sync.Mutex
	db     *sql.DB
	dir    string
	closed bool
}

func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(dir, "automation.db")
	dsn := "file:" + filepath.ToSlash(dbPath) + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := initSchema(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	s := &Store{db: db, dir: dir}
	if err := s.seedBuiltins(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func initSchema(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS automation_templates (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			category TEXT NOT NULL DEFAULT 'general',
			source TEXT NOT NULL DEFAULT 'local',
			version TEXT NOT NULL DEFAULT 'v1',
			steps_json TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS automation_tasks (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			template_id TEXT NOT NULL DEFAULT '',
			profile_ids_json TEXT NOT NULL,
			steps_json TEXT NOT NULL,
			interval_seconds INTEGER NOT NULL DEFAULT 0,
			enabled INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'idle',
			last_run_at TEXT NOT NULL DEFAULT '',
			next_run_at TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS automation_runs (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL,
			task_name TEXT NOT NULL,
			profile_id TEXT NOT NULL,
			status TEXT NOT NULL,
			started_at TEXT NOT NULL,
			ended_at TEXT NOT NULL DEFAULT '',
			current_step INTEGER NOT NULL DEFAULT 0,
			total_steps INTEGER NOT NULL DEFAULT 0,
			error_msg TEXT NOT NULL DEFAULT '',
			log_json TEXT NOT NULL DEFAULT '[]'
		)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_runs_started ON automation_runs(started_at DESC)`,
		`CREATE TABLE IF NOT EXISTS automation_skills (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			content TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1,
			builtin INTEGER NOT NULL DEFAULT 0,
			source TEXT NOT NULL DEFAULT 'local',
			version TEXT NOT NULL DEFAULT 'v1',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return s.db.Close()
}

func (s *Store) seedBuiltins() error {
	now := nowISO()
	for _, sk := range BuiltinSkills() {
		_, err := s.db.Exec(
			`INSERT OR IGNORE INTO automation_skills (id,name,content,enabled,builtin,source,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
			sk.ID, sk.Name, sk.Content, 1, 1, "builtin", sk.Version, now, now,
		)
		if err != nil {
			return err
		}
	}
	return nil
}

// --- Templates ---

func (s *Store) ListTemplates() ([]Template, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT id,name,description,category,source,version,steps_json,created_at,updated_at FROM automation_templates ORDER BY updated_at DESC, name ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Template{}
	for rows.Next() {
		var t Template
		var stepsRaw string
		if err := rows.Scan(&t.ID, &t.Name, &t.Description, &t.Category, &t.Source, &t.Version, &stepsRaw, &t.CreatedAt, &t.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(stepsRaw), &t.Steps)
		if t.Steps == nil {
			t.Steps = []Step{}
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) GetTemplate(id string) (Template, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.getTemplateLocked(id)
}

func (s *Store) getTemplateLocked(id string) (Template, error) {
	var t Template
	var stepsRaw string
	err := s.db.QueryRow(`SELECT id,name,description,category,source,version,steps_json,created_at,updated_at FROM automation_templates WHERE id=?`, id).
		Scan(&t.ID, &t.Name, &t.Description, &t.Category, &t.Source, &t.Version, &stepsRaw, &t.CreatedAt, &t.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Template{}, ErrNotFound
	}
	if err != nil {
		return Template{}, err
	}
	_ = json.Unmarshal([]byte(stepsRaw), &t.Steps)
	if t.Steps == nil {
		t.Steps = []Step{}
	}
	return t, nil
}

func (s *Store) SaveTemplate(in Template) (Template, error) {
	name, err := validateName(in.Name)
	if err != nil {
		return Template{}, err
	}
	if len(in.Description) > MaxDescBytes {
		return Template{}, fmt.Errorf("%w: description too long", ErrInvalid)
	}
	steps, err := ValidateSteps(in.Steps)
	if err != nil {
		return Template{}, err
	}
	cat := strings.TrimSpace(in.Category)
	if cat == "" {
		cat = "general"
	}
	src := strings.TrimSpace(in.Source)
	if src == "" {
		src = "local"
	}
	ver := strings.TrimSpace(in.Version)
	if ver == "" {
		ver = "v1"
	}
	stepsJSON, err := json.Marshal(steps)
	if err != nil {
		return Template{}, err
	}
	now := nowISO()
	s.mu.Lock()
	defer s.mu.Unlock()
	if in.ID == "" {
		in.ID = newID()
		t := Template{ID: in.ID, Name: name, Description: strings.TrimSpace(in.Description), Category: cat, Source: src, Version: ver, Steps: steps, CreatedAt: now, UpdatedAt: now}
		if _, err := s.db.Exec(
			`INSERT INTO automation_templates (id,name,description,category,source,version,steps_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
			t.ID, t.Name, t.Description, t.Category, t.Source, t.Version, string(stepsJSON), t.CreatedAt, t.UpdatedAt,
		); err != nil {
			return Template{}, err
		}
		return t, nil
	}
	cur, err := s.getTemplateLocked(in.ID)
	if err != nil {
		return Template{}, err
	}
	t := Template{ID: cur.ID, Name: name, Description: strings.TrimSpace(in.Description), Category: cat, Source: cur.Source, Version: ver, Steps: steps, CreatedAt: cur.CreatedAt, UpdatedAt: now}
	if _, err := s.db.Exec(
		`UPDATE automation_templates SET name=?,description=?,category=?,version=?,steps_json=?,updated_at=? WHERE id=?`,
		t.Name, t.Description, t.Category, t.Version, string(stepsJSON), t.UpdatedAt, t.ID,
	); err != nil {
		return Template{}, err
	}
	return t, nil
}

func (s *Store) DuplicateTemplate(id string) (Template, error) {
	t, err := s.GetTemplate(id)
	if err != nil {
		return Template{}, err
	}
	t.ID = ""
	t.Name = t.Name + " (copy)"
	if len(t.Name) > MaxNameBytes {
		t.Name = t.Name[:MaxNameBytes]
	}
	t.Source = "local"
	return s.SaveTemplate(t)
}

func (s *Store) DeleteTemplate(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM automation_templates WHERE id=?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) InstallHubItem(hubID string) (Template, error) {
	for _, item := range BuiltinHub() {
		if item.ID == hubID {
			return s.SaveTemplate(Template{
				Name:        item.Name,
				Description: item.Description,
				Category:    item.Category,
				Source:      "hub:" + item.ID,
				Version:     item.Version,
				Steps:       item.Steps,
			})
		}
	}
	return Template{}, ErrNotFound
}

// --- Tasks ---

func validateProfileIDs(ids []string) ([]string, error) {
	if len(ids) > MaxProfilesPerTask {
		return nil, fmt.Errorf("%w: too many profiles", ErrInvalid)
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || len(id) > 128 || strings.ContainsAny(id, "\x00\r\n") {
			continue
		}
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out, nil
}

func (s *Store) ListTasks() ([]Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT id,name,template_id,profile_ids_json,steps_json,interval_seconds,enabled,status,last_run_at,next_run_at,created_at,updated_at FROM automation_tasks ORDER BY updated_at DESC, name ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Task{}
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) GetTask(id string) (Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.getTaskLocked(id)
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanTask(r rowScanner) (Task, error) {
	var t Task
	var profRaw, stepsRaw string
	var enabled int
	if err := r.Scan(&t.ID, &t.Name, &t.TemplateID, &profRaw, &stepsRaw, &t.IntervalSeconds, &enabled, &t.Status, &t.LastRunAt, &t.NextRunAt, &t.CreatedAt, &t.UpdatedAt); err != nil {
		return Task{}, err
	}
	t.Enabled = enabled != 0
	_ = json.Unmarshal([]byte(profRaw), &t.ProfileIDs)
	if t.ProfileIDs == nil {
		t.ProfileIDs = []string{}
	}
	_ = json.Unmarshal([]byte(stepsRaw), &t.Steps)
	if t.Steps == nil {
		t.Steps = []Step{}
	}
	return t, nil
}

func (s *Store) getTaskLocked(id string) (Task, error) {
	t, err := scanTask(s.db.QueryRow(`SELECT id,name,template_id,profile_ids_json,steps_json,interval_seconds,enabled,status,last_run_at,next_run_at,created_at,updated_at FROM automation_tasks WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Task{}, ErrNotFound
	}
	return t, err
}

func (s *Store) SaveTask(in Task) (Task, error) {
	name, err := validateName(in.Name)
	if err != nil {
		return Task{}, err
	}
	pids, err := validateProfileIDs(in.ProfileIDs)
	if err != nil {
		return Task{}, err
	}
	steps, err := ValidateSteps(in.Steps)
	if err != nil {
		return Task{}, err
	}
	interval := in.IntervalSeconds
	if interval < 0 {
		interval = 0
	}
	if interval > 0 && interval < 30 {
		return Task{}, fmt.Errorf("%w: intervalSeconds must be 0 or >= 30", ErrInvalid)
	}
	enabled := in.Enabled && interval >= 30 && len(pids) > 0
	nextRun := ""
	if enabled {
		nextRun = time.Now().UTC().Add(time.Duration(interval) * time.Second).Format(time.RFC3339Nano)
	}
	profJSON, _ := json.Marshal(pids)
	stepsJSON, _ := json.Marshal(steps)
	now := nowISO()
	s.mu.Lock()
	defer s.mu.Unlock()
	if in.ID == "" {
		t := Task{ID: newID(), Name: name, TemplateID: strings.TrimSpace(in.TemplateID), ProfileIDs: pids, Steps: steps, IntervalSeconds: interval, Enabled: enabled, Status: "idle", NextRunAt: nextRun, CreatedAt: now, UpdatedAt: now}
		en := 0
		if t.Enabled {
			en = 1
		}
		if _, err := s.db.Exec(
			`INSERT INTO automation_tasks (id,name,template_id,profile_ids_json,steps_json,interval_seconds,enabled,status,last_run_at,next_run_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
			t.ID, t.Name, t.TemplateID, string(profJSON), string(stepsJSON), t.IntervalSeconds, en, t.Status, "", t.NextRunAt, t.CreatedAt, t.UpdatedAt,
		); err != nil {
			return Task{}, err
		}
		return t, nil
	}
	cur, err := s.getTaskLocked(in.ID)
	if err != nil {
		return Task{}, err
	}
	en := 0
	if enabled {
		en = 1
	}
	t := cur
	t.Name, t.TemplateID, t.ProfileIDs, t.Steps, t.IntervalSeconds, t.Enabled, t.NextRunAt, t.UpdatedAt = name, strings.TrimSpace(in.TemplateID), pids, steps, interval, enabled, nextRun, now
	if _, err := s.db.Exec(
		`UPDATE automation_tasks SET name=?,template_id=?,profile_ids_json=?,steps_json=?,interval_seconds=?,enabled=?,next_run_at=?,updated_at=? WHERE id=?`,
		t.Name, t.TemplateID, string(profJSON), string(stepsJSON), t.IntervalSeconds, en, t.NextRunAt, t.UpdatedAt, t.ID,
	); err != nil {
		return Task{}, err
	}
	return t, nil
}

func (s *Store) updateTaskStatus(id, status, lastRun, nextRun string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	_, _ = s.db.Exec(`UPDATE automation_tasks SET status=?,last_run_at=?,next_run_at=?,updated_at=? WHERE id=?`, status, lastRun, nextRun, nowISO(), id)
}

func (s *Store) DeleteTask(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM automation_tasks WHERE id=?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Runs ---

func (s *Store) saveRun(r Run) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	logJSON, _ := json.Marshal(r.Logs)
	if r.Logs == nil {
		logJSON = []byte("[]")
	}
	_, err := s.db.Exec(
		`INSERT OR REPLACE INTO automation_runs (id,task_id,task_name,profile_id,status,started_at,ended_at,current_step,total_steps,error_msg,log_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		r.ID, r.TaskID, r.TaskName, r.ProfileID, r.Status, r.StartedAt, r.EndedAt, r.CurrentStep, r.TotalSteps, r.Error, string(logJSON),
	)
	if err != nil {
		return err
	}
	_, _ = s.db.Exec(`DELETE FROM automation_runs WHERE id NOT IN (SELECT id FROM automation_runs ORDER BY started_at DESC LIMIT ?)`, MaxRunLogs)
	return nil
}

func (s *Store) ListRuns(limit int) ([]Run, error) {
	if limit <= 0 || limit > MaxRunLogs {
		limit = 50
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT id,task_id,task_name,profile_id,status,started_at,ended_at,current_step,total_steps,error_msg,log_json FROM automation_runs ORDER BY started_at DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Run{}
	for rows.Next() {
		var r Run
		var logRaw string
		if err := rows.Scan(&r.ID, &r.TaskID, &r.TaskName, &r.ProfileID, &r.Status, &r.StartedAt, &r.EndedAt, &r.CurrentStep, &r.TotalSteps, &r.Error, &logRaw); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(logRaw), &r.Logs)
		if r.Logs == nil {
			r.Logs = []StepLog{}
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// --- Skills ---

func (s *Store) ListSkills() ([]Skill, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT id,name,content,enabled,builtin,source,version,created_at,updated_at FROM automation_skills ORDER BY builtin DESC, name ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Skill{}
	for rows.Next() {
		var sk Skill
		var en, bi int
		if err := rows.Scan(&sk.ID, &sk.Name, &sk.Content, &en, &bi, &sk.Source, &sk.Version, &sk.CreatedAt, &sk.UpdatedAt); err != nil {
			return nil, err
		}
		sk.Enabled = en != 0
		sk.Builtin = bi != 0
		out = append(out, sk)
	}
	return out, rows.Err()
}

func (s *Store) SaveSkill(name, content, source string) (Skill, error) {
	name, err := validateName(name)
	if err != nil {
		return Skill{}, err
	}
	if strings.ContainsAny(name, `/\`) {
		return Skill{}, fmt.Errorf("%w: skill name cannot contain slashes", ErrInvalid)
	}
	if strings.TrimSpace(content) == "" || len(content) > MaxSkillBytes {
		return Skill{}, fmt.Errorf("%w: skill content must be 1..%d bytes", ErrInvalid, MaxSkillBytes)
	}
	if source == "" {
		source = "local"
	}
	now := nowISO()
	s.mu.Lock()
	defer s.mu.Unlock()
	var existing Skill
	var en, bi int
	err = s.db.QueryRow(`SELECT id,name,content,enabled,builtin,source,version,created_at,updated_at FROM automation_skills WHERE name=?`, name).
		Scan(&existing.ID, &existing.Name, &existing.Content, &en, &bi, &existing.Source, &existing.Version, &existing.CreatedAt, &existing.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		sk := Skill{ID: newID(), Name: name, Content: content, Enabled: true, Builtin: false, Source: source, Version: "v1", CreatedAt: now, UpdatedAt: now}
		if _, err := s.db.Exec(
			`INSERT INTO automation_skills (id,name,content,enabled,builtin,source,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
			sk.ID, sk.Name, sk.Content, 1, 0, sk.Source, sk.Version, sk.CreatedAt, sk.UpdatedAt,
		); err != nil {
			return Skill{}, err
		}
		return sk, nil
	}
	if err != nil {
		return Skill{}, err
	}
	existing.Content = content
	existing.Enabled = en != 0
	existing.Builtin = bi != 0
	existing.UpdatedAt = now
	if _, err := s.db.Exec(`UPDATE automation_skills SET content=?,updated_at=? WHERE id=?`, content, now, existing.ID); err != nil {
		return Skill{}, err
	}
	return existing, nil
}

func (s *Store) SetSkillEnabled(id string, enabled bool) (Skill, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	en := 0
	if enabled {
		en = 1
	}
	res, err := s.db.Exec(`UPDATE automation_skills SET enabled=?,updated_at=? WHERE id=?`, en, nowISO(), id)
	if err != nil {
		return Skill{}, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return Skill{}, ErrNotFound
	}
	var sk Skill
	var en2, bi int
	err = s.db.QueryRow(`SELECT id,name,content,enabled,builtin,source,version,created_at,updated_at FROM automation_skills WHERE id=?`, id).
		Scan(&sk.ID, &sk.Name, &sk.Content, &en2, &bi, &sk.Source, &sk.Version, &sk.CreatedAt, &sk.UpdatedAt)
	if err != nil {
		return Skill{}, err
	}
	sk.Enabled = en2 != 0
	sk.Builtin = bi != 0
	return sk, nil
}

func (s *Store) DeleteSkill(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var bi int
	err := s.db.QueryRow(`SELECT builtin FROM automation_skills WHERE id=?`, id).Scan(&bi)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if bi != 0 {
		return ErrBuiltin
	}
	_, err = s.db.Exec(`DELETE FROM automation_skills WHERE id=?`, id)
	return err
}
