package aiagent

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
	_ "modernc.org/sqlite"
)

var (
	ErrInvalid  = errors.New("invalid agent request")
	ErrNotFound = errors.New("agent record not found")
)

type Config struct {
	Mode        string `json:"mode"` // "local" or "openai-compatible"
	BaseURL     string `json:"baseUrl"`
	Model       string `json:"model"`
	APIKey      string `json:"apiKey,omitempty"`
	AutoApprove bool   `json:"autoApprove"`
}

// ConfigView never leaks the raw API key to the renderer.
type ConfigView struct {
	Mode          string `json:"mode"`
	BaseURL       string `json:"baseUrl"`
	Model         string `json:"model"`
	HasAPIKey     bool   `json:"hasApiKey"`
	APIKeyPreview string `json:"apiKeyPreview,omitempty"`
	AutoApprove   bool   `json:"autoApprove"`
}

type Conversation struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type Message struct {
	ID             string            `json:"id"`
	ConversationID string            `json:"conversationId"`
	Role           string            `json:"role"` // "user" | "assistant" | "system"
	Content        string            `json:"content"`
	Plan           []automation.Step `json:"plan,omitempty"`
	ProfileIDs     []string          `json:"profileIds,omitempty"`
	RunStatus      string            `json:"runStatus,omitempty"` // "", "pending_approval", "running", "completed", "failed", "cancelled"
	CreatedAt      string            `json:"createdAt"`
}

type Service struct {
	mu     sync.Mutex
	dir    string
	db     *sql.DB
	cfg    Config
	runner *automation.Runner
	closed bool
}

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

func nowISO() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func Open(dir string, runner *automation.Runner) (*Service, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(dir, "agent.db")
	dsn := "file:" + filepath.ToSlash(dbPath) + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS agent_conversations (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS agent_messages (
			id TEXT PRIMARY KEY,
			conversation_id TEXT NOT NULL,
			role TEXT NOT NULL,
			content TEXT NOT NULL,
			plan_json TEXT NOT NULL DEFAULT '[]',
			profile_ids_json TEXT NOT NULL DEFAULT '[]',
			run_status TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			FOREIGN KEY(conversation_id) REFERENCES agent_conversations(id) ON DELETE CASCADE
		)`,
		`CREATE INDEX IF NOT EXISTS idx_agent_msg_conv ON agent_messages(conversation_id, created_at ASC)`,
	}
	for _, st := range stmts {
		if _, err := db.Exec(st); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	s := &Service{dir: dir, db: db, runner: runner, cfg: Config{Mode: "local", Model: "gpt-4o-mini"}}
	s.loadConfig()
	return s, nil
}

func (s *Service) cfgPath() string { return filepath.Join(s.dir, "config.json") }

func (s *Service) loadConfig() {
	b, err := os.ReadFile(s.cfgPath())
	if err != nil {
		return
	}
	var c Config
	if json.Unmarshal(b, &c) == nil {
		if c.Mode != "openai-compatible" {
			c.Mode = "local"
		}
		s.cfg = c
	}
}

func maskKey(k string) string {
	k = strings.TrimSpace(k)
	if len(k) < 8 {
		if k == "" {
			return ""
		}
		return "****"
	}
	return "••••" + k[len(k)-4:]
}

func (s *Service) GetConfig() ConfigView {
	s.mu.Lock()
	defer s.mu.Unlock()
	return ConfigView{
		Mode:          s.cfg.Mode,
		BaseURL:       s.cfg.BaseURL,
		Model:         s.cfg.Model,
		HasAPIKey:     strings.TrimSpace(s.cfg.APIKey) != "",
		APIKeyPreview: maskKey(s.cfg.APIKey),
		AutoApprove:   s.cfg.AutoApprove,
	}
}

func (s *Service) SaveConfig(mode, baseURL, model, apiKey string, clearKey, autoApprove bool) (ConfigView, error) {
	if mode != "local" && mode != "openai-compatible" {
		mode = "local"
	}
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if mode == "openai-compatible" {
		u, err := url.Parse(baseURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return ConfigView{}, fmt.Errorf("%w: baseUrl must be a valid http(s) URL", ErrInvalid)
		}
	}
	s.mu.Lock()
	next := s.cfg
	next.Mode = mode
	next.BaseURL = baseURL
	next.Model = strings.TrimSpace(model)
	next.AutoApprove = autoApprove
	if clearKey {
		next.APIKey = ""
	} else if strings.TrimSpace(apiKey) != "" {
		next.APIKey = strings.TrimSpace(apiKey)
	}
	b, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		s.mu.Unlock()
		return ConfigView{}, err
	}
	tmp := s.cfgPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		s.mu.Unlock()
		return ConfigView{}, err
	}
	if err := os.Rename(tmp, s.cfgPath()); err != nil {
		_ = os.Remove(tmp)
		s.mu.Unlock()
		return ConfigView{}, err
	}
	s.cfg = next
	view := ConfigView{
		Mode:          next.Mode,
		BaseURL:       next.BaseURL,
		Model:         next.Model,
		HasAPIKey:     strings.TrimSpace(next.APIKey) != "",
		APIKeyPreview: maskKey(next.APIKey),
		AutoApprove:   next.AutoApprove,
	}
	s.mu.Unlock()
	return view, nil
}

func (s *Service) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return s.db.Close()
}

func (s *Service) ListConversations() ([]Conversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT id,title,created_at,updated_at FROM agent_conversations ORDER BY updated_at DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Conversation{}
	for rows.Next() {
		var c Conversation
		if err := rows.Scan(&c.ID, &c.Title, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Service) CreateConversation(title string) (Conversation, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		title = "新对话"
	}
	if len([]rune(title)) > 48 {
		title = string([]rune(title)[:48])
	}
	now := nowISO()
	c := Conversation{ID: newID(), Title: title, CreatedAt: now, UpdatedAt: now}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`INSERT INTO agent_conversations (id,title,created_at,updated_at) VALUES (?,?,?,?)`, c.ID, c.Title, c.CreatedAt, c.UpdatedAt)
	return c, err
}

func (s *Service) DeleteConversation(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM agent_conversations WHERE id=?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Service) ListMessages(conversationID string) ([]Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT id,conversation_id,role,content,plan_json,profile_ids_json,run_status,created_at FROM agent_messages WHERE conversation_id=? ORDER BY created_at ASC`, conversationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Message{}
	for rows.Next() {
		var m Message
		var planRaw, pidsRaw string
		if err := rows.Scan(&m.ID, &m.ConversationID, &m.Role, &m.Content, &planRaw, &pidsRaw, &m.RunStatus, &m.CreatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(planRaw), &m.Plan)
		_ = json.Unmarshal([]byte(pidsRaw), &m.ProfileIDs)
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Service) saveMessageLocked(m Message) error {
	planB, _ := json.Marshal(m.Plan)
	if m.Plan == nil {
		planB = []byte("[]")
	}
	pidsB, _ := json.Marshal(m.ProfileIDs)
	if m.ProfileIDs == nil {
		pidsB = []byte("[]")
	}
	_, err := s.db.Exec(
		`INSERT OR REPLACE INTO agent_messages (id,conversation_id,role,content,plan_json,profile_ids_json,run_status,created_at) VALUES (?,?,?,?,?,?,?,?)`,
		m.ID, m.ConversationID, m.Role, m.Content, string(planB), string(pidsB), m.RunStatus, m.CreatedAt,
	)
	if err != nil {
		return err
	}
	_, _ = s.db.Exec(`UPDATE agent_conversations SET updated_at=? WHERE id=?`, nowISO(), m.ConversationID)
	return nil
}

type SendResult struct {
	Conversation Conversation `json:"conversation"`
	UserMessage  Message      `json:"userMessage"`
	Assistant    Message      `json:"assistantMessage"`
}

func (s *Service) Send(ctx context.Context, conversationID, prompt string, profileIDs, skillNames []string, attachmentNote string) (SendResult, error) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" || len(prompt) > 16*1024 {
		return SendResult{}, fmt.Errorf("%w: prompt must be 1..16384 bytes", ErrInvalid)
	}
	var conv Conversation
	if conversationID == "" {
		var err error
		conv, err = s.CreateConversation(prompt)
		if err != nil {
			return SendResult{}, err
		}
		conversationID = conv.ID
	} else {
		s.mu.Lock()
		err := s.db.QueryRow(`SELECT id,title,created_at,updated_at FROM agent_conversations WHERE id=?`, conversationID).
			Scan(&conv.ID, &conv.Title, &conv.CreatedAt, &conv.UpdatedAt)
		s.mu.Unlock()
		if err != nil {
			return SendResult{}, ErrNotFound
		}
	}
	userContent := prompt
	if strings.TrimSpace(attachmentNote) != "" {
		userContent += "\n\n[附件备注]\n" + strings.TrimSpace(attachmentNote)
	}
	userMsg := Message{
		ID:             newID(),
		ConversationID: conversationID,
		Role:           "user",
		Content:        userContent,
		ProfileIDs:     profileIDs,
		CreatedAt:      nowISO(),
	}
	s.mu.Lock()
	cfg := s.cfg
	if err := s.saveMessageLocked(userMsg); err != nil {
		s.mu.Unlock()
		return SendResult{}, err
	}
	s.mu.Unlock()

	var steps []automation.Step
	var reply string
	if cfg.Mode == "openai-compatible" && cfg.BaseURL != "" {
		var err error
		steps, reply, err = callOpenAICompatible(ctx, cfg, prompt, skillNames)
		if err != nil {
			reply = "OpenAI 兼容接口调用失败：" + err.Error() + "。已回退至本地规划器。\n"
			localSteps, localReply := PlanLocal(prompt, skillNames)
			steps = localSteps
			reply += localReply
		}
	} else {
		steps, reply = PlanLocal(prompt, skillNames)
	}

	if len(steps) > 0 {
		if valid, err := automation.ValidateSteps(steps); err == nil {
			steps = valid
		} else {
			steps = nil
			reply += "\n（模型返回步骤未通过安全校验：" + err.Error() + "）"
		}
	}

	runStatus := ""
	if len(steps) > 0 {
		runStatus = "pending_approval"
	}
	assistantMsg := Message{
		ID:             newID(),
		ConversationID: conversationID,
		Role:           "assistant",
		Content:        reply,
		Plan:           steps,
		ProfileIDs:     profileIDs,
		RunStatus:      runStatus,
		CreatedAt:      nowISO(),
	}
	s.mu.Lock()
	if err := s.saveMessageLocked(assistantMsg); err != nil {
		s.mu.Unlock()
		return SendResult{}, err
	}
	s.mu.Unlock()

	if cfg.AutoApprove && len(steps) > 0 && len(profileIDs) > 0 && s.runner != nil {
		updated, err := s.ApproveAndRun(ctx, conversationID, assistantMsg.ID, profileIDs)
		if err == nil {
			assistantMsg = updated
		}
	}
	return SendResult{Conversation: conv, UserMessage: userMsg, Assistant: assistantMsg}, nil
}

func (s *Service) ApproveAndRun(ctx context.Context, conversationID, messageID string, profileIDs []string) (Message, error) {
	if s.runner == nil {
		return Message{}, errors.New("automation runner unavailable")
	}
	s.mu.Lock()
	var m Message
	var planRaw, pidsRaw string
	err := s.db.QueryRow(`SELECT id,conversation_id,role,content,plan_json,profile_ids_json,run_status,created_at FROM agent_messages WHERE id=? AND conversation_id=?`, messageID, conversationID).
		Scan(&m.ID, &m.ConversationID, &m.Role, &m.Content, &planRaw, &pidsRaw, &m.RunStatus, &m.CreatedAt)
	if err != nil {
		s.mu.Unlock()
		return Message{}, ErrNotFound
	}
	_ = json.Unmarshal([]byte(planRaw), &m.Plan)
	_ = json.Unmarshal([]byte(pidsRaw), &m.ProfileIDs)
	if len(m.Plan) == 0 {
		s.mu.Unlock()
		return Message{}, fmt.Errorf("%w: message has no executable steps", ErrInvalid)
	}
	if len(profileIDs) > 0 {
		m.ProfileIDs = profileIDs
	}
	if len(m.ProfileIDs) == 0 {
		s.mu.Unlock()
		return Message{}, fmt.Errorf("%w: select at least one running profile", ErrInvalid)
	}
	m.RunStatus = "running"
	_ = s.saveMessageLocked(m)
	s.mu.Unlock()

	summaryLines := make([]string, 0, len(m.ProfileIDs))
	finalStatus := "completed"
	for _, pid := range m.ProfileIDs {
		run, err := s.runner.RunStepsSync(ctx, "agent:"+messageID, "AI Agent Plan", pid, m.Plan)
		if err != nil {
			finalStatus = "failed"
			if errors.Is(err, context.Canceled) {
				finalStatus = "cancelled"
			}
			summaryLines = append(summaryLines, fmt.Sprintf("[%s] %s: %s", pid, run.Status, err.Error()))
		} else {
			lastOut := ""
			if len(run.Logs) > 0 {
				lastOut = run.Logs[len(run.Logs)-1].Output
				if len(lastOut) > 300 {
					lastOut = lastOut[:300] + "..."
				}
			}
			summaryLines = append(summaryLines, fmt.Sprintf("[%s] completed (%d steps) %s", pid, len(run.Logs), lastOut))
		}
	}

	s.mu.Lock()
	m.RunStatus = finalStatus
	_ = s.saveMessageLocked(m)
	resultMsg := Message{
		ID:             newID(),
		ConversationID: conversationID,
		Role:           "system",
		Content:        strings.Join(summaryLines, "\n"),
		ProfileIDs:     m.ProfileIDs,
		RunStatus:      finalStatus,
		CreatedAt:      nowISO(),
	}
	_ = s.saveMessageLocked(resultMsg)
	s.mu.Unlock()
	return m, nil
}

func callOpenAICompatible(ctx context.Context, cfg Config, prompt string, skills []string) ([]automation.Step, string, error) {
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/chat/completions"
	sys := "You are OpenBrowser local browser automation planner. Reply ONLY with JSON: {\"reply\":\"short summary\",\"steps\":[{\"action\":\"open_tab|navigate|reload|close_tab|list_tabs|wait|click_selector|type_text|eval_read|export_cookies\",\"url\":\"http(s)://...\",\"selector\":\"...\",\"text\":\"...\",\"expression\":\"...\",\"waitMs\":500,\"label\":\"...\"}]}. Only http(s) URLs are allowed."
	if len(skills) > 0 {
		sys += " Active skills: " + strings.Join(skills, ", ")
	}
	body, err := json.Marshal(map[string]any{
		"model": cfg.Model,
		"messages": []map[string]string{
			{"role": "system", "content": sys},
			{"role": "user", "content": prompt},
		},
		"temperature": 0.1,
	})
	if err != nil {
		return nil, "", err
	}
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	if cfg.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 256*1024))
	if err != nil {
		return nil, "", err
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, "", fmt.Errorf("HTTP %d", res.StatusCode)
	}
	var completion struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(raw, &completion); err != nil || len(completion.Choices) == 0 {
		return nil, "", errors.New("unexpected completion response")
	}
	content := strings.TrimSpace(completion.Choices[0].Message.Content)
	content = strings.TrimPrefix(content, "```json")
	content = strings.TrimPrefix(content, "```")
	content = strings.TrimSuffix(content, "```")
	content = strings.TrimSpace(content)
	var parsed struct {
		Reply string            `json:"reply"`
		Steps []automation.Step `json:"steps"`
	}
	if err := json.Unmarshal([]byte(content), &parsed); err != nil {
		return nil, content, nil
	}
	if parsed.Reply == "" {
		parsed.Reply = "已生成可执行步骤。"
	}
	return parsed.Steps, parsed.Reply, nil
}
