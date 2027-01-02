package windowsync

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

type fakeSyncDriver struct {
	mu      sync.Mutex
	tabs    map[string][]processes.Tab
	typed   map[string]string
	reloads map[string]int
}

func newFakeSyncDriver() *fakeSyncDriver {
	return &fakeSyncDriver{
		tabs: map[string][]processes.Tab{
			"m":  {{ID: "m1", URL: "http://127.0.0.1:9000/start"}},
			"f1": {{ID: "f1a", URL: "http://127.0.0.1:9000/start"}},
			"f2": {{ID: "f2a", URL: "http://127.0.0.1:9000/start"}},
		},
		typed:   map[string]string{},
		reloads: map[string]int{},
	}
}

func (d *fakeSyncDriver) ListTabs(_ context.Context, pid string) ([]processes.Tab, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]processes.Tab, len(d.tabs[pid]))
	copy(out, d.tabs[pid])
	return out, nil
}
func (d *fakeSyncDriver) OpenTab(_ context.Context, pid, rawURL string) (processes.Tab, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	t := processes.Tab{ID: pid + "-new", URL: rawURL}
	d.tabs[pid] = append(d.tabs[pid], t)
	return t, nil
}
func (d *fakeSyncDriver) CloseTab(_ context.Context, pid, target string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	var next []processes.Tab
	for _, t := range d.tabs[pid] {
		if t.ID != target {
			next = append(next, t)
		}
	}
	d.tabs[pid] = next
	return nil
}
func (d *fakeSyncDriver) NavigateTab(_ context.Context, pid, targetID, rawURL string) (processes.Tab, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range d.tabs[pid] {
		if d.tabs[pid][i].ID == targetID {
			d.tabs[pid][i].URL = rawURL
			return d.tabs[pid][i], nil
		}
	}
	return processes.Tab{ID: targetID, URL: rawURL}, nil
}
func (d *fakeSyncDriver) ReloadTab(_ context.Context, pid, _ string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.reloads[pid]++
	return nil
}
func (d *fakeSyncDriver) TypeText(_ context.Context, pid, _, _, text string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.typed[pid] = text
	return nil
}
func (d *fakeSyncDriver) ScrollTo(_ context.Context, _, _ string, _, _ int) error { return nil }
func (d *fakeSyncDriver) GetScrollPosition(_ context.Context, _, _ string) (int, int, error) {
	return 0, 0, nil
}

func TestWindowSyncMirrorAndBatchActions(t *testing.T) {
	drv := newFakeSyncDriver()
	svc, err := Open(t.TempDir(), func() (BrowserDriver, error) { return drv, nil })
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	if _, err := svc.Start(context.Background(), "m", []string{"m"}, DefaultPrefs()); !errors.Is(err, ErrNeedWindows) {
		t.Fatalf("expected ErrNeedWindows, got %v", err)
	}

	prefs := Prefs{SyncNavigate: true, SyncReload: true, SyncTabs: true, PollIntervalMs: 400}
	if _, err := svc.Start(context.Background(), "m", []string{"f1", "f2"}, prefs); err != nil {
		t.Fatal(err)
	}

	// Wait for baseline poll, then mutate master URL.
	time.Sleep(500 * time.Millisecond)
	drv.mu.Lock()
	drv.tabs["m"][0].URL = "http://127.0.0.1:9000/page2"
	drv.mu.Unlock()

	deadline := time.Now().Add(2 * time.Second)
	mirrored := false
	for time.Now().Before(deadline) {
		drv.mu.Lock()
		u1, u2 := drv.tabs["f1"][0].URL, drv.tabs["f2"][0].URL
		drv.mu.Unlock()
		if u1 == "http://127.0.0.1:9000/page2" && u2 == "http://127.0.0.1:9000/page2" {
			mirrored = true
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !mirrored {
		t.Fatal("expected master navigation to mirror to both followers")
	}

	if _, err := svc.OpenSites(context.Background(), nil, []string{"http://127.0.0.1:9000/extra"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.OpenSites(context.Background(), nil, []string{"file:///etc/passwd"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for file URL, got %v", err)
	}
	if _, err := svc.SendText(context.Background(), nil, "different", "#q", []string{"alpha", "beta", "gamma"}); err != nil {
		t.Fatal(err)
	}
	if drv.typed["m"] != "alpha" || drv.typed["f1"] != "beta" || drv.typed["f2"] != "gamma" {
		t.Fatalf("unexpected different-mode text: %+v", drv.typed)
	}
	if _, err := svc.ReloadAll(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if drv.reloads["m"] != 1 || drv.reloads["f1"] != 1 {
		t.Fatalf("expected reloads on all windows: %+v", drv.reloads)
	}
	if _, err := svc.CloseExtraTabs(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if len(drv.tabs["f1"]) != 1 {
		t.Fatalf("expected 1 tab left on f1, got %d", len(drv.tabs["f1"]))
	}
	st := svc.Stop()
	if st.Running {
		t.Fatal("expected stopped status")
	}
}
