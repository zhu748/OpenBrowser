package windowsync

import (
	"context"
	"errors"
	"testing"
)

type boundsFake struct {
	fakeSyncDriver
	calls []string
	fail  bool
}

func (b *boundsFake) SetWindowBounds(ctx context.Context, profileID string, x, y, w, h int) error {
	b.calls = append(b.calls, profileID)
	if b.fail {
		return errors.New("window bounds control is only supported on Chromium CDP")
	}
	return nil
}

func TestTypingDelayClampAndApplyLayout(t *testing.T) {
	drv := &boundsFake{}
	s, err := Open(t.TempDir(), func() (BrowserDriver, error) { return drv, nil })
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p, err := s.SavePrefs(Prefs{PollIntervalMs: 100, TypingDelayMs: 999})
	if err != nil {
		t.Fatal(err)
	}
	if p.PollIntervalMs != 400 || p.TypingDelayMs != 500 {
		t.Fatalf("unexpected clamped prefs: %+v", p)
	}
	if _, err := s.ApplyLayout(context.Background(), []string{"p1"}, "invalid"); err == nil {
		t.Fatal("expected error for invalid layout mode")
	}
	for _, mode := range []string{"grid", "tile", "cascade"} {
		rep, err := s.ApplyLayout(context.Background(), []string{"p1", "p2"}, mode)
		if err != nil {
			t.Fatalf("layout %s failed: %v", mode, err)
		}
		if len(rep.Results) != 2 || !rep.Results[0].OK || !rep.Results[1].OK {
			t.Fatalf("unexpected report for %s: %+v", mode, rep)
		}
	}
	drv.fail = true
	rep, err := s.ApplyLayout(context.Background(), []string{"ff1"}, "grid")
	if err != nil {
		t.Fatal(err)
	}
	if rep.Results[0].OK {
		t.Fatalf("expected BiDi unsupported result to report OK=false: %+v", rep)
	}
}
