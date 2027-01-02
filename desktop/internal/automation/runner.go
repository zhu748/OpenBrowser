package automation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// BrowserDriver is implemented by processes.Supervisor and mocked in unit tests.
type BrowserDriver interface {
	ListTabs(ctx context.Context, profileID string) ([]processes.Tab, error)
	OpenTab(ctx context.Context, profileID, rawURL string) (processes.Tab, error)
	CloseTab(ctx context.Context, profileID, target string) error
	NavigateTab(ctx context.Context, profileID, targetID, rawURL string) (processes.Tab, error)
	ReloadTab(ctx context.Context, profileID, targetID string) error
	EvalRead(ctx context.Context, profileID, targetID, expr string) (string, error)
	ClickSelector(ctx context.Context, profileID, targetID, selector string) error
	TypeText(ctx context.Context, profileID, targetID, selector, text string) error
	ExportCookies(ctx context.Context, profileID string) ([]processes.Cookie, error)
}

type DriverProvider func() (BrowserDriver, error)

type Runner struct {
	store          *Store
	driverProvider DriverProvider

	mu        sync.Mutex
	active    map[string]context.CancelFunc // key: taskID or runID
	wg        sync.WaitGroup
	schedStop context.CancelFunc
	closed    bool
}

func NewRunner(store *Store, provider DriverProvider) *Runner {
	return &Runner{
		store:          store,
		driverProvider: provider,
		active:         map[string]context.CancelFunc{},
	}
}

func (r *Runner) StartScheduler(parent context.Context) {
	r.mu.Lock()
	if r.closed || r.schedStop != nil {
		r.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parent)
	r.schedStop = cancel
	r.wg.Add(1)
	r.mu.Unlock()
	go func() {
		defer r.wg.Done()
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				r.runDueTasks(ctx)
			}
		}
	}()
}

func (r *Runner) runDueTasks(ctx context.Context) {
	tasks, err := r.store.ListTasks()
	if err != nil {
		return
	}
	now := time.Now().UTC()
	for _, task := range tasks {
		if ctx.Err() != nil {
			return
		}
		if !task.Enabled || task.IntervalSeconds < 30 || len(task.ProfileIDs) == 0 || task.NextRunAt == "" {
			continue
		}
		due, err := time.Parse(time.RFC3339Nano, task.NextRunAt)
		if err != nil || now.Before(due) {
			continue
		}
		next := now.Add(time.Duration(task.IntervalSeconds) * time.Second).Format(time.RFC3339Nano)
		r.store.updateTaskStatus(task.ID, task.Status, task.LastRunAt, next)
		_, _ = r.StartTask(ctx, task.ID)
	}
}

func (r *Runner) Close() {
	r.mu.Lock()
	r.closed = true
	if r.schedStop != nil {
		r.schedStop()
		r.schedStop = nil
	}
	for _, cancel := range r.active {
		cancel()
	}
	r.mu.Unlock()
	r.wg.Wait()
}

func (r *Runner) Cancel(id string) bool {
	r.mu.Lock()
	cancel, ok := r.active[id]
	r.mu.Unlock()
	if ok {
		cancel()
	}
	return ok
}

// StartTask executes a persisted task asynchronously across its configured profiles.
func (r *Runner) StartTask(parent context.Context, taskID string) ([]Run, error) {
	task, err := r.store.GetTask(taskID)
	if err != nil {
		return nil, err
	}
	if len(task.ProfileIDs) == 0 {
		return nil, fmt.Errorf("%w: task has no target profiles", ErrInvalid)
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, errors.New("automation runner is closing")
	}
	if _, busy := r.active[taskID]; busy {
		r.mu.Unlock()
		return nil, ErrBusy
	}
	ctx, cancel := context.WithCancel(parent)
	r.active[taskID] = cancel
	r.wg.Add(1)
	r.mu.Unlock()

	now := nowISO()
	runs := make([]Run, 0, len(task.ProfileIDs))
	for _, pid := range task.ProfileIDs {
		run := Run{
			ID:         newID(),
			TaskID:     task.ID,
			TaskName:   task.Name,
			ProfileID:  pid,
			Status:     "running",
			StartedAt:  now,
			TotalSteps: len(task.Steps),
			Logs:       []StepLog{},
		}
		_ = r.store.saveRun(run)
		runs = append(runs, run)
	}
	nextRun := task.NextRunAt
	if task.Enabled && task.IntervalSeconds >= 30 {
		nextRun = time.Now().UTC().Add(time.Duration(task.IntervalSeconds) * time.Second).Format(time.RFC3339Nano)
	}
	r.store.updateTaskStatus(task.ID, "running", now, nextRun)

	go func() {
		defer r.wg.Done()
		defer func() {
			cancel()
			r.mu.Lock()
			delete(r.active, taskID)
			r.mu.Unlock()
		}()
		finalStatus := "completed"
		for i := range runs {
			res := r.executeRun(ctx, runs[i], task.Steps)
			if res.Status == "cancelled" {
				finalStatus = "cancelled"
			} else if res.Status == "failed" && finalStatus != "cancelled" {
				finalStatus = "failed"
			}
		}
		r.store.updateTaskStatus(task.ID, finalStatus, nowISO(), nextRun)
	}()
	return runs, nil
}

// RunStepsSync runs validated steps synchronously against one profile (used by
// AI Agent execution and tests) while persisting the run log in SQLite.
func (r *Runner) RunStepsSync(ctx context.Context, taskID, taskName, profileID string, steps []Step) (Run, error) {
	validSteps, err := ValidateSteps(steps)
	if err != nil {
		return Run{}, err
	}
	run := Run{
		ID:         newID(),
		TaskID:     taskID,
		TaskName:   taskName,
		ProfileID:  profileID,
		Status:     "running",
		StartedAt:  nowISO(),
		TotalSteps: len(validSteps),
		Logs:       []StepLog{},
	}
	_ = r.store.saveRun(run)
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		run.Status = "cancelled"
		run.EndedAt = nowISO()
		_ = r.store.saveRun(run)
		return run, context.Canceled
	}
	runCtx, cancel := context.WithCancel(ctx)
	r.active[run.ID] = cancel
	r.mu.Unlock()
	defer func() {
		cancel()
		r.mu.Lock()
		delete(r.active, run.ID)
		r.mu.Unlock()
	}()
	final := r.executeRun(runCtx, run, validSteps)
	if final.Status == "failed" {
		return final, errors.New(final.Error)
	}
	if final.Status == "cancelled" {
		return final, context.Canceled
	}
	return final, nil
}

func (r *Runner) executeRun(ctx context.Context, run Run, steps []Step) Run {
	drv, err := r.driverProvider()
	if err != nil {
		run.Status = "failed"
		run.Error = err.Error()
		run.EndedAt = nowISO()
		_ = r.store.saveRun(run)
		return run
	}
	for i, step := range steps {
		if ctx.Err() != nil {
			run.Status = "cancelled"
			run.Error = "cancelled"
			run.EndedAt = nowISO()
			_ = r.store.saveRun(run)
			return run
		}
		stepCtx, stepCancel := context.WithTimeout(ctx, 25*time.Second)
		start := time.Now()
		output, err := runOneStep(stepCtx, drv, run.ProfileID, step)
		stepCancel()
		dur := time.Since(start).Milliseconds()
		logEntry := StepLog{Index: i + 1, Action: string(step.Action), Duration: dur, Output: output}
		if err != nil {
			if ctx.Err() != nil {
				logEntry.Status = "cancelled"
				logEntry.Detail = "cancelled"
				run.Status = "cancelled"
				run.Error = "cancelled"
			} else {
				logEntry.Status = "failed"
				logEntry.Detail = err.Error()
				run.Status = "failed"
				run.Error = fmt.Sprintf("step %d (%s): %v", i+1, step.Action, err)
			}
			run.CurrentStep = i + 1
			run.Logs = append(run.Logs, logEntry)
			run.EndedAt = nowISO()
			_ = r.store.saveRun(run)
			return run
		}
		logEntry.Status = "ok"
		run.CurrentStep = i + 1
		run.Logs = append(run.Logs, logEntry)
		_ = r.store.saveRun(run)
	}
	run.Status = "completed"
	run.EndedAt = nowISO()
	_ = r.store.saveRun(run)
	return run
}

func runOneStep(ctx context.Context, drv BrowserDriver, profileID string, s Step) (string, error) {
	switch s.Action {
	case ActionOpenTab:
		tab, err := drv.OpenTab(ctx, profileID, s.URL)
		if err != nil {
			return "", err
		}
		b, _ := json.Marshal(tab)
		return string(b), nil
	case ActionNavigate:
		tab, err := drv.NavigateTab(ctx, profileID, s.Target, s.URL)
		if err != nil {
			return "", err
		}
		b, _ := json.Marshal(tab)
		return string(b), nil
	case ActionReload:
		return "reloaded", drv.ReloadTab(ctx, profileID, s.Target)
	case ActionCloseTab:
		target := s.Target
		if target == "" {
			tabs, err := drv.ListTabs(ctx, profileID)
			if err != nil {
				return "", err
			}
			if len(tabs) == 0 {
				return "", errors.New("no tab to close")
			}
			target = tabs[len(tabs)-1].ID
		}
		return target, drv.CloseTab(ctx, profileID, target)
	case ActionListTabs:
		tabs, err := drv.ListTabs(ctx, profileID)
		if err != nil {
			return "", err
		}
		b, _ := json.Marshal(tabs)
		return string(b), nil
	case ActionWait:
		t := time.NewTimer(time.Duration(s.WaitMs) * time.Millisecond)
		defer t.Stop()
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-t.C:
			return fmt.Sprintf("waited %dms", s.WaitMs), nil
		}
	case ActionClickSelector:
		return s.Selector, drv.ClickSelector(ctx, profileID, s.Target, s.Selector)
	case ActionTypeText:
		return fmt.Sprintf("typed %d bytes", len(s.Text)), drv.TypeText(ctx, profileID, s.Target, s.Selector, s.Text)
	case ActionEvalRead:
		return drv.EvalRead(ctx, profileID, s.Target, s.Expression)
	case ActionExportCookies:
		// Never log raw cookie values in run logs; report count only.
		cookies, err := drv.ExportCookies(ctx, profileID)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("%d cookies observed", len(cookies)), nil
	default:
		return "", fmt.Errorf("%w: unsupported action %q", ErrInvalid, s.Action)
	}
}
