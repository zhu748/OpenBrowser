package windowsync

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

var (
	ErrInvalid     = errors.New("invalid window sync request")
	ErrNeedWindows = errors.New("at least two running windows are required")
	ErrNotRunning  = errors.New("window sync is not running")
)

const maxLogEntries = 60

// BrowserDriver is satisfied by processes.Supervisor and mocked in tests.
type BrowserDriver interface {
	ListTabs(ctx context.Context, profileID string) ([]processes.Tab, error)
	OpenTab(ctx context.Context, profileID, rawURL string) (processes.Tab, error)
	CloseTab(ctx context.Context, profileID, target string) error
	NavigateTab(ctx context.Context, profileID, targetID, rawURL string) (processes.Tab, error)
	ReloadTab(ctx context.Context, profileID, targetID string) error
	TypeText(ctx context.Context, profileID, targetID, selector, text string) error
	ScrollTo(ctx context.Context, profileID, targetID string, x, y int) error
	GetScrollPosition(ctx context.Context, profileID, targetID string) (int, int, error)
}

type Prefs struct {
	SyncNavigate   bool `json:"syncNavigate"`
	SyncReload     bool `json:"syncReload"`
	SyncTabs       bool `json:"syncTabs"`
	SyncScroll     bool `json:"syncScroll"`
	PollIntervalMs int  `json:"pollIntervalMs"`
	TypingDelayMs  int  `json:"typingDelayMs"`
}

func DefaultPrefs() Prefs {
	return Prefs{
		SyncNavigate:   true,
		SyncReload:     true,
		SyncTabs:       true,
		SyncScroll:     false,
		PollIntervalMs: 1000,
		TypingDelayMs:  0,
	}
}

func normalizePrefs(p Prefs) Prefs {
	if p.PollIntervalMs == 0 {
		p.PollIntervalMs = 1000
	}
	if p.PollIntervalMs < 400 {
		p.PollIntervalMs = 400
	}
	if p.PollIntervalMs > 5000 {
		p.PollIntervalMs = 5000
	}
	if p.TypingDelayMs < 0 {
		p.TypingDelayMs = 0
	}
	if p.TypingDelayMs > 500 {
		p.TypingDelayMs = 500
	}
	return p
}

type LogEntry struct {
	Time   string `json:"time"`
	Level  string `json:"level"`
	Action string `json:"action"`
	Detail string `json:"detail"`
}

type Status struct {
	Running     bool       `json:"running"`
	MasterID    string     `json:"masterId"`
	FollowerIDs []string   `json:"followerIds"`
	Prefs       Prefs      `json:"prefs"`
	StartedAt   string     `json:"startedAt,omitempty"`
	LastSyncAt  string     `json:"lastSyncAt,omitempty"`
	SyncCount   int        `json:"syncCount"`
	ErrorCount  int        `json:"errorCount"`
	LastError   string     `json:"lastError,omitempty"`
	Logs        []LogEntry `json:"logs"`
}

type ProfileResult struct {
	ProfileID string `json:"profileId"`
	OK        bool   `json:"ok"`
	Detail    string `json:"detail,omitempty"`
}

type ActionReport struct {
	Action  string          `json:"action"`
	Results []ProfileResult `json:"results"`
}

type Service struct {
	dir      string
	provider func() (BrowserDriver, error)

	mu        sync.Mutex
	prefs     Prefs
	running   bool
	masterID  string
	followers []string
	startedAt string
	lastSync  string
	syncCount int
	errCount  int
	lastErr   string
	logs      []LogEntry
	cancel    context.CancelFunc
	wg        sync.WaitGroup
}

func Open(dir string, provider func() (BrowserDriver, error)) (*Service, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Service{
		dir:      dir,
		provider: provider,
		prefs:    DefaultPrefs(),
		logs:     []LogEntry{},
	}
	s.loadPrefs()
	return s, nil
}

func (s *Service) prefsPath() string { return filepath.Join(s.dir, "prefs.json") }

func (s *Service) loadPrefs() {
	b, err := os.ReadFile(s.prefsPath())
	if err != nil {
		return
	}
	var p Prefs
	if json.Unmarshal(b, &p) == nil {
		s.prefs = normalizePrefs(p)
	}
}

func (s *Service) SavePrefs(p Prefs) (Prefs, error) {
	p = normalizePrefs(p)
	b, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return Prefs{}, err
	}
	tmp := s.prefsPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return Prefs{}, err
	}
	if err := os.Rename(tmp, s.prefsPath()); err != nil {
		_ = os.Remove(tmp)
		return Prefs{}, err
	}
	s.mu.Lock()
	s.prefs = p
	s.mu.Unlock()
	return p, nil
}

func (s *Service) addLogLocked(level, action, detail string) {
	entry := LogEntry{
		Time:   time.Now().UTC().Format(time.RFC3339),
		Level:  level,
		Action: action,
		Detail: detail,
	}
	s.logs = append(s.logs, entry)
	if len(s.logs) > maxLogEntries {
		s.logs = append([]LogEntry(nil), s.logs[len(s.logs)-maxLogEntries:]...)
	}
}

func (s *Service) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	followers := make([]string, len(s.followers))
	copy(followers, s.followers)
	logs := make([]LogEntry, len(s.logs))
	copy(logs, s.logs)
	return Status{
		Running:     s.running,
		MasterID:    s.masterID,
		FollowerIDs: followers,
		Prefs:       s.prefs,
		StartedAt:   s.startedAt,
		LastSyncAt:  s.lastSync,
		SyncCount:   s.syncCount,
		ErrorCount:  s.errCount,
		LastError:   s.lastErr,
		Logs:        logs,
	}
}

func validateHTTPURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("%w: only http(s) URLs are allowed", ErrInvalid)
	}
	return u.String(), nil
}

func isHTTPURL(raw string) bool {
	_, err := validateHTTPURL(raw)
	return err == nil
}

func uniqueFollowers(master string, followers []string) []string {
	seen := map[string]bool{master: true}
	out := make([]string, 0, len(followers))
	for _, f := range followers {
		f = strings.TrimSpace(f)
		if f == "" || seen[f] {
			continue
		}
		seen[f] = true
		out = append(out, f)
	}
	return out
}

func (s *Service) Start(parent context.Context, masterID string, followerIDs []string, prefs Prefs) (Status, error) {
	masterID = strings.TrimSpace(masterID)
	followers := uniqueFollowers(masterID, followerIDs)
	if masterID == "" || len(followers) == 0 {
		return Status{}, ErrNeedWindows
	}
	if _, err := s.SavePrefs(prefs); err != nil {
		return Status{}, err
	}
	prefs = normalizePrefs(prefs)
	s.Stop()
	drv, err := s.provider()
	if err != nil {
		return Status{}, err
	}
	ctx, cancel := context.WithCancel(parent)
	s.mu.Lock()
	s.running = true
	s.masterID = masterID
	s.followers = followers
	s.prefs = prefs
	s.startedAt = time.Now().UTC().Format(time.RFC3339Nano)
	s.lastErr = ""
	s.syncCount = 0
	s.errCount = 0
	s.cancel = cancel
	s.addLogLocked("info", "start", fmt.Sprintf("master=%s followers=%d", masterID, len(followers)))
	s.wg.Add(1)
	s.mu.Unlock()

	go s.pollLoop(ctx, drv, masterID, followers, prefs)
	return s.Status(), nil
}

func (s *Service) Stop() Status {
	s.mu.Lock()
	cancel := s.cancel
	wasRunning := s.running
	s.cancel = nil
	s.running = false
	if wasRunning {
		s.addLogLocked("info", "stop", "window sync stopped")
	}
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.wg.Wait()
	return s.Status()
}

func (s *Service) Close() {
	s.Stop()
}

func (s *Service) pollLoop(ctx context.Context, drv BrowserDriver, masterID string, followers []string, prefs Prefs) {
	defer s.wg.Done()
	var lastURLs []string
	var lastX, lastY int
	haveScroll := false
	ticker := time.NewTicker(time.Duration(prefs.PollIntervalMs) * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			tickCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			tabs, err := drv.ListTabs(tickCtx, masterID)
			if err != nil {
				cancel()
				s.recordError("poll_master", err)
				continue
			}
			urls := make([]string, 0, len(tabs))
			for _, t := range tabs {
				urls = append(urls, t.URL)
			}
			if lastURLs == nil {
				lastURLs = urls
				if prefs.SyncScroll && len(tabs) > 0 && isHTTPURL(tabs[0].URL) {
					if x, y, serr := drv.GetScrollPosition(tickCtx, masterID, tabs[0].ID); serr == nil {
						lastX, lastY, haveScroll = x, y, true
					}
				}
				cancel()
				continue
			}
			changed := false
			if prefs.SyncTabs && len(urls) > len(lastURLs) {
				for i := len(lastURLs); i < len(urls); i++ {
					if isHTTPURL(urls[i]) {
						s.mirrorOpenTab(tickCtx, drv, followers, urls[i])
						changed = true
					}
				}
			} else if prefs.SyncTabs && len(urls) < len(lastURLs) && len(urls) > 0 {
				s.mirrorCloseExtraTabs(tickCtx, drv, followers, len(urls))
				changed = true
			}
			if prefs.SyncNavigate {
				limit := len(urls)
				if len(lastURLs) < limit {
					limit = len(lastURLs)
				}
				for i := 0; i < limit; i++ {
					if urls[i] != lastURLs[i] && isHTTPURL(urls[i]) {
						s.mirrorNavigateIndex(tickCtx, drv, followers, i, urls[i])
						changed = true
					}
				}
			}
			if prefs.SyncScroll && len(tabs) > 0 && isHTTPURL(tabs[0].URL) {
				if x, y, serr := drv.GetScrollPosition(tickCtx, masterID, tabs[0].ID); serr == nil {
					if haveScroll && (x != lastX || y != lastY) {
						s.mirrorScroll(tickCtx, drv, followers, x, y)
						changed = true
					}
					lastX, lastY, haveScroll = x, y, true
				}
			}
			lastURLs = urls
			if changed {
				s.mu.Lock()
				s.lastSync = time.Now().UTC().Format(time.RFC3339Nano)
				s.syncCount++
				s.mu.Unlock()
			}
			cancel()
		}
	}
}

func (s *Service) mirrorOpenTab(ctx context.Context, drv BrowserDriver, followers []string, rawURL string) {
	for _, fid := range followers {
		if _, err := drv.OpenTab(ctx, fid, rawURL); err != nil {
			s.recordError("open_tab:"+fid, err)
		}
	}
	s.recordInfo("open_tab", rawURL)
}

func (s *Service) mirrorCloseExtraTabs(ctx context.Context, drv BrowserDriver, followers []string, keep int) {
	if keep < 1 {
		keep = 1
	}
	for _, fid := range followers {
		tabs, err := drv.ListTabs(ctx, fid)
		if err != nil {
			s.recordError("close_tab:"+fid, err)
			continue
		}
		for i := len(tabs) - 1; i >= keep; i-- {
			if err := drv.CloseTab(ctx, fid, tabs[i].ID); err != nil {
				s.recordError("close_tab:"+fid, err)
			}
		}
	}
	s.recordInfo("close_extra_tabs", fmt.Sprintf("keep=%d", keep))
}

func (s *Service) mirrorNavigateIndex(ctx context.Context, drv BrowserDriver, followers []string, idx int, rawURL string) {
	for _, fid := range followers {
		tabs, err := drv.ListTabs(ctx, fid)
		if err != nil {
			s.recordError("navigate:"+fid, err)
			continue
		}
		if idx < len(tabs) {
			if _, err := drv.NavigateTab(ctx, fid, tabs[idx].ID, rawURL); err != nil {
				s.recordError("navigate:"+fid, err)
			}
		} else {
			if _, err := drv.OpenTab(ctx, fid, rawURL); err != nil {
				s.recordError("navigate_open:"+fid, err)
			}
		}
	}
	s.recordInfo("navigate", rawURL)
}

func (s *Service) mirrorScroll(ctx context.Context, drv BrowserDriver, followers []string, x, y int) {
	for _, fid := range followers {
		if err := drv.ScrollTo(ctx, fid, "", x, y); err != nil {
			s.recordError("scroll:"+fid, err)
		}
	}
}

func (s *Service) recordError(action string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.errCount++
	s.lastErr = err.Error()
	s.addLogLocked("error", action, err.Error())
}

func (s *Service) recordInfo(action, detail string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.addLogLocked("info", action, detail)
}

func (s *Service) targetList(override []string) ([]string, error) {
	if len(override) > 0 {
		seen := map[string]bool{}
		out := make([]string, 0, len(override))
		for _, id := range override {
			id = strings.TrimSpace(id)
			if id != "" && !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
		if len(out) > 0 {
			return out, nil
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.masterID == "" {
		return nil, ErrNotRunning
	}
	out := make([]string, 0, 1+len(s.followers))
	out = append(out, s.masterID)
	out = append(out, s.followers...)
	return out, nil
}

func (s *Service) OpenSites(ctx context.Context, targetIDs []string, rawURLs []string) (ActionReport, error) {
	urls := make([]string, 0, len(rawURLs))
	for _, raw := range rawURLs {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		u, err := validateHTTPURL(raw)
		if err != nil {
			return ActionReport{}, err
		}
		urls = append(urls, u)
	}
	if len(urls) == 0 || len(urls) > 20 {
		return ActionReport{}, fmt.Errorf("%w: provide 1..20 http(s) URLs", ErrInvalid)
	}
	targets, err := s.targetList(targetIDs)
	if err != nil {
		return ActionReport{}, err
	}
	drv, err := s.provider()
	if err != nil {
		return ActionReport{}, err
	}
	report := ActionReport{Action: "open_sites", Results: make([]ProfileResult, 0, len(targets))}
	for _, pid := range targets {
		opCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		var lastErr error
		opened := 0
		for _, u := range urls {
			if _, e := drv.OpenTab(opCtx, pid, u); e != nil {
				lastErr = e
			} else {
				opened++
			}
		}
		cancel()
		if lastErr != nil && opened == 0 {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: false, Detail: lastErr.Error()})
		} else {
			detail := fmt.Sprintf("opened %d/%d", opened, len(urls))
			if lastErr != nil {
				detail += ": " + lastErr.Error()
			}
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: lastErr == nil, Detail: detail})
		}
	}
	s.recordInfo("open_sites", fmt.Sprintf("%d urls -> %d windows", len(urls), len(targets)))
	return report, nil
}

func (s *Service) SendText(ctx context.Context, targetIDs []string, mode, selector string, lines []string) (ActionReport, error) {
	cleaned := make([]string, 0, len(lines))
	for _, l := range lines {
		if strings.TrimSpace(l) != "" {
			cleaned = append(cleaned, l)
		}
	}
	if len(cleaned) == 0 {
		return ActionReport{}, fmt.Errorf("%w: provide at least one line of text", ErrInvalid)
	}
	if mode == "" {
		mode = "same"
	}
	if mode != "same" && mode != "different" && mode != "random" {
		return ActionReport{}, fmt.Errorf("%w: mode must be same, different, or random", ErrInvalid)
	}
	targets, err := s.targetList(targetIDs)
	if err != nil {
		return ActionReport{}, err
	}
	drv, err := s.provider()
	if err != nil {
		return ActionReport{}, err
	}
	report := ActionReport{Action: "send_text", Results: make([]ProfileResult, 0, len(targets))}
	for i, pid := range targets {
		text := cleaned[0]
		switch mode {
		case "different":
			text = cleaned[i%len(cleaned)]
		case "random":
			n, rerr := rand.Int(rand.Reader, big.NewInt(int64(len(cleaned))))
			if rerr == nil {
				text = cleaned[n.Int64()]
			}
		}
		opCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := drv.TypeText(opCtx, pid, "", selector, text)
		cancel()
		if err != nil {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: false, Detail: err.Error()})
		} else {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: true, Detail: fmt.Sprintf("sent %d bytes", len(text))})
		}
	}
	s.recordInfo("send_text", fmt.Sprintf("mode=%s windows=%d", mode, len(targets)))
	return report, nil
}

func (s *Service) ReloadAll(ctx context.Context, targetIDs []string) (ActionReport, error) {
	targets, err := s.targetList(targetIDs)
	if err != nil {
		return ActionReport{}, err
	}
	drv, err := s.provider()
	if err != nil {
		return ActionReport{}, err
	}
	report := ActionReport{Action: "reload_all", Results: make([]ProfileResult, 0, len(targets))}
	for _, pid := range targets {
		opCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := drv.ReloadTab(opCtx, pid, "")
		cancel()
		if err != nil {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: false, Detail: err.Error()})
		} else {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: true, Detail: "reloaded"})
		}
	}
	s.recordInfo("reload_all", fmt.Sprintf("windows=%d", len(targets)))
	return report, nil
}

func (s *Service) CloseExtraTabs(ctx context.Context, targetIDs []string) (ActionReport, error) {
	targets, err := s.targetList(targetIDs)
	if err != nil {
		return ActionReport{}, err
	}
	drv, err := s.provider()
	if err != nil {
		return ActionReport{}, err
	}
	report := ActionReport{Action: "close_extra_tabs", Results: make([]ProfileResult, 0, len(targets))}
	for _, pid := range targets {
		opCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		tabs, err := drv.ListTabs(opCtx, pid)
		if err != nil {
			cancel()
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: false, Detail: err.Error()})
			continue
		}
		closed := 0
		var lastErr error
		for i := len(tabs) - 1; i >= 1; i-- {
			if e := drv.CloseTab(opCtx, pid, tabs[i].ID); e != nil {
				lastErr = e
			} else {
				closed++
			}
		}
		cancel()
		if lastErr != nil && closed == 0 {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: false, Detail: lastErr.Error()})
		} else {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: lastErr == nil, Detail: fmt.Sprintf("closed %d tabs", closed)})
		}
	}
	s.recordInfo("close_extra_tabs", fmt.Sprintf("windows=%d", len(targets)))
	return report, nil
}

// WindowBoundsDriver is optionally implemented by BrowserDriver (Chromium CDP).
type WindowBoundsDriver interface {
	SetWindowBounds(ctx context.Context, profileID string, x, y, width, height int) error
}

// ApplyLayout arranges running browser windows into grid, tile, or cascade
// presets. Firefox BiDi windows return an explicit unsupported error item.
func (s *Service) ApplyLayout(ctx context.Context, targetIDs []string, mode string) (ActionReport, error) {
	if mode != "grid" && mode != "tile" && mode != "cascade" {
		return ActionReport{}, fmt.Errorf("%w: unsupported layout mode %q", ErrInvalid, mode)
	}
	targets, err := s.targetList(targetIDs)
	if err != nil {
		return ActionReport{}, err
	}
	drv, err := s.provider()
	if err != nil {
		return ActionReport{}, err
	}
	bd, ok := drv.(WindowBoundsDriver)
	if !ok {
		return ActionReport{}, errors.New("window bounds layout driver unavailable")
	}
	const screenW, screenH = 1440, 900
	n := len(targets)
	cols := 2
	if mode == "tile" {
		cols = n
		if cols < 1 {
			cols = 1
		}
	} else if n > 4 {
		cols = 3
	} else if n <= 1 {
		cols = 1
	}
	rows := (n + cols - 1) / cols
	if rows < 1 {
		rows = 1
	}
	cellW := screenW / cols
	if cellW < 320 {
		cellW = 320
	}
	cellH := screenH / rows
	if cellH < 240 {
		cellH = 240
	}
	report := ActionReport{Action: "apply_layout_" + mode, Results: make([]ProfileResult, 0, n)}
	for i, pid := range targets {
		x, y, w, h := 0, 0, cellW, cellH
		if mode == "cascade" {
			x = 40 + (i%8)*36
			y = 40 + (i%8)*36
			w = 960
			h = 680
		} else {
			col := i % cols
			row := i / cols
			x = col * cellW
			y = row * cellH
		}
		opCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := bd.SetWindowBounds(opCtx, pid, x, y, w, h)
		cancel()
		if err != nil {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: false, Detail: err.Error()})
		} else {
			report.Results = append(report.Results, ProfileResult{ProfileID: pid, OK: true, Detail: fmt.Sprintf("%dx%d@%d,%d", w, h, x, y)})
		}
	}
	s.recordInfo("layout_"+mode, fmt.Sprintf("windows=%d", n))
	return report, nil
}
